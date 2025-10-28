// Cloudflare Worker — Notion Uptime Check + History (status-change only)
// ENV (Produção: Workers Settings → Variables & Secrets | Local: .dev.vars):
//   NOTION_TOKEN                (obrigatório; começa por ntn_)
//   NOTION_VERSION              (YYYY-MM-DD; default "2022-06-28")
//   NOTION_DATABASE_ID          (DB "Monitores")
//   NOTION_HISTORY_DATABASE_ID  (opcional; DB "Histórico")
//   NOTION_HISTORY_TITLE_PROP   (opcional; default "Name" ou "Registo" se definires)
//   NOTION_HISTORY_DATE_PROP    (opcional; default "Verificação")
//   RUN_KEY                     (opcional; se definido, /run exige ?key=...)
//   CHECK_TIMEOUT_MS            (opcional; default 8000)
//   MAX_PARALLEL_CHECKS         (opcional; default 10)
//   HISTORY_DEBUG               (opcional; "1" = gravar histórico mesmo sem mudança)
//   USER_AGENT                  (opcional; ex: "Checkup/1.0 (+workers.0x5244.com)")
//   STRICT_2XX                  (opcional; "1" = só 2xx contam como Up; por omissão <400 = Up)
//   NOTION_ACTIVE_PROP          (opcional; nome do checkbox que ativa/desativa monitor; default "Ativo")
//
// DB "Monitores" (nomes/tipos):
//   URL (url), Status (select: Up/Down/Unknown/Untracked), Código HTTP (number),
//   Latência (ms) (number), Última verificação (date), Mensagem (rich text)
//   (opcional) Ativo (checkbox)
//
// DB "Histórico":
//   <Title> (ex. "Registo"), Monitor (Relation→Monitores), Status (select),
//   Código HTTP (number), Latência (ms) (number), Verificação (date), Mensagem (rich text)

const DEFAULTS = {
  NOTION_VERSION: "2022-06-28",
  CHECK_TIMEOUT_MS: 15000,
  MAX_PARALLEL_CHECKS: 10,
  UPDATE_THROTTLE_MS: 350,   // ~3 req/s para evitar rate-limit
  HISTORY_THROTTLE_MS: 200,
};

// ---------- Utils ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowISO = () => new Date().toISOString();
const pad2 = (n) => String(n).padStart(2, "0");
const tsHuman = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

function assertEnv(env) {
  const errs = [];
  if (!(env.NOTION_TOKEN || "").startsWith("ntn_")) errs.push("NOTION_TOKEN inválido (deve começar por ntn_)");
  if (!String(env.NOTION_DATABASE_ID || "").trim()) errs.push("NOTION_DATABASE_ID em falta");
  const ver = (env.NOTION_VERSION || DEFAULTS.NOTION_VERSION).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ver)) errs.push("NOTION_VERSION deve ser YYYY-MM-DD");
  if (errs.length) throw new Error("Config inválida: " + errs.join("; "));
}

function cleanId(id) {
  // aceita com/sem hífens; remove espaços/caracteres estranhos
  return (id || "").trim().replace(/[^\da-fA-F-]/g, "");
}

function normalizeUrl(u) {
  if (!u) return null;
  u = u.trim();
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  try { new URL(u); return u; } catch { return null; }
}

// ---------- Notion helpers ----------
async function notionFetch(path, env, init = {}) {
  const url = `https://api.notion.com/v1/${path}`;
  const headers = {
    "Authorization": `Bearer ${env.NOTION_TOKEN}`,
    "Notion-Version": (env.NOTION_VERSION || DEFAULTS.NOTION_VERSION).trim(),
    "Content-Type": "application/json",
    ...(init.headers || {}),
  };
  const res = await fetch(url, { ...init, headers });

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("Retry-After") || 1);
    await sleep(Math.max(1, retryAfter) * 1000);
    return notionFetch(path, env, init);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Notion ${res.status}: ${text}`);
  }
  try { return await res.json(); } catch { return {}; }
}

async function* iterateMonitors(env) {
  let cursor;
  const dbId = cleanId(env.NOTION_DATABASE_ID);
  do {
    const data = await notionFetch(`databases/${encodeURIComponent(dbId)}/query`, env, {
      method: "POST",
      body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }),
    });
    for (const page of data.results || []) yield page;
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
}

const getUrlFromPage = (page) => normalizeUrl(page?.properties?.["URL"]?.url || null);
const isActiveFromPage = (page, env) => {
  const propName = (env.NOTION_ACTIVE_PROP || "Ativo").trim();
  if (!propName) return true;
  const prop = page?.properties?.[propName];
  const value = typeof prop?.checkbox === "boolean" ? prop.checkbox : undefined;
  return value !== false;
};
const getStatusFromPage = (page) => page?.properties?.["Status"]?.select?.name || "Unknown";

// ---------- HTTP check (robusto) ----------
async function checkUrl(target, timeoutMs, env) {
  const start = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const r = await fetch(target, {
      method: "GET",                 // alguns WAF bloqueiam HEAD
      redirect: "follow",            // segue 301/302/308
      signal: ctrl.signal,
      headers: {
        "User-Agent": env.USER_AGENT || "Checkup/1.0 (+notion-uptime)",
        "Accept": "*/*",
        "Cache-Control": "no-cache",
      },
    });

    const code = r.status;
    const latency = Date.now() - start;

    // Por omissão consideramos < 400 como Up (3xx contam como Up).
    const strict2xx = (env.STRICT_2XX === "1");
    const ok = strict2xx ? (code >= 200 && code < 300) : (code < 400);

    return { status: ok ? "Up" : "Down", code, latency, message: r.statusText || "" };
  } catch (e) {
    const raw = (e && (e.message || String(e))) || "";
    let msg = "Network error";
    if (/DNS|ENOTFOUND|getaddrinfo|Name or service not known/i.test(raw)) msg = "DNS lookup failed";
    if (e.name === "AbortError") msg = "Timeout";
    return { status: "Down", code: null, latency: Date.now() - start, message: msg };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Updates na página do Monitor ----------
async function updateMonitorPage(pageId, result, env) {
  const props = {
    "Status": { select: { name: result.status } },
    "Código HTTP": { number: result.code ?? null },
    "Latência (ms)": { number: result.latency ?? null },
    "Última verificação": { date: { start: nowISO() } },
    "Mensagem": { rich_text: [{ type: "text", text: { content: (result.message || "").slice(0, 200) } }] },
  };
  await sleep(DEFAULTS.UPDATE_THROTTLE_MS);
  await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
    method: "PATCH",
    headers: {
      "Authorization": `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": (env.NOTION_VERSION || DEFAULTS.NOTION_VERSION).trim(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ properties: props }),
  });
}

// ---------- Histórico (DB separada) ----------
async function createHistoryRow(monitorPageId, result, env, prevStatus = "Unknown") {
  const histDb = cleanId(env.NOTION_HISTORY_DATABASE_ID);
  if (!histDb) return; // sem DB de histórico configurada, ignora

  const titleProp = (env.NOTION_HISTORY_TITLE_PROP || "Name").trim() || "Name";
  const dateProp  = (env.NOTION_HISTORY_DATE_PROP  || "Verificação").trim() || "Verificação";
  const transition = `${prevStatus} → ${result.status}`;
  const msg = `${transition} | ${result.message || ""}`.trim();

  const body = {
    parent: { database_id: histDb },
    properties: {
      [titleProp]: { title: [{ type: "text", text: { content: tsHuman() } }] },
      "Monitor": { relation: [{ id: monitorPageId }] },
      "Status": { select: { name: result.status } },
      "Código HTTP": { number: result.code ?? null },
      "Latência (ms)": { number: result.latency ?? null },
      [dateProp]: { date: { start: nowISO() } },
      "Mensagem": { rich_text: [{ type: "text", text: { content: msg.slice(0, 200) } }] },
    },
  };

  await sleep(DEFAULTS.HISTORY_THROTTLE_MS);
  await notionFetch("pages", env, { method: "POST", body: JSON.stringify(body) });
  console.log("[history] row created:", monitorPageId, result.status, result.code);
}

// ---------- Concorrência limitada ----------
async function mapLimited(items, limit, fn) {
  const out = [];
  const running = new Set();
  for (const item of items) {
    const p = Promise.resolve().then(() => fn(item));
    out.push(p);
    running.add(p);
    p.finally(() => running.delete(p));
    if (running.size >= limit) await Promise.race(running);
  }
  return Promise.all(out);
}

// ---------- Fluxo principal ----------
async function runChecks(env) {
  assertEnv(env);

  const timeoutMs = Number(env.CHECK_TIMEOUT_MS || DEFAULTS.CHECK_TIMEOUT_MS);
  const maxPar = Number(env.MAX_PARALLEL_CHECKS || DEFAULTS.MAX_PARALLEL_CHECKS);

  const monitors = [];
  const inactiveMonitors = [];
  for await (const page of iterateMonitors(env)) {
    const url = getUrlFromPage(page);
    if (!url) continue;
    const prevStatus = getStatusFromPage(page);         // status antes do update
    if (!isActiveFromPage(page, env)) {
      inactiveMonitors.push({ pageId: page.id, prevStatus });
      continue;
    }
    monitors.push({ pageId: page.id, url, prevStatus });
  }

  console.log(`[checkup] ${monitors.length} monitor(es) a verificar`);

  const results = await mapLimited(monitors, maxPar, async (m) => {
    const result = await checkUrl(m.url, timeoutMs, env);
    return { ...m, result };
  });

  const forceHistory = (env.HISTORY_DEBUG === "1");

  for (const r of results) {
    try {
      await updateMonitorPage(r.pageId, r.result, env);

      // só cria histórico quando há mudança de estado, ou se HISTORY_DEBUG=1
      const changed = r.result.status !== r.prevStatus;
      if (changed || forceHistory) {
        await createHistoryRow(r.pageId, r.result, env, r.prevStatus);
      }
    } catch (e) {
      console.error("[checkup] update/history falhou:", r.pageId, e.message);
    }
  }

  for (const inactive of inactiveMonitors) {
    try {
      if (inactive.prevStatus === "Untracked") continue;
      const result = {
        status: "Untracked",
        code: null,
        latency: null,
        message: "Monitor desativado",
      };
      await updateMonitorPage(inactive.pageId, result, env);
    } catch (e) {
      console.error("[checkup] set untracked falhou:", inactive.pageId, e.message);
    }
  }

  console.log("[checkup] terminado");
}

// ---------- Handlers ----------
export default {
  async scheduled(_event, env, _ctx) {
    await runChecks(env);
  },

  async fetch(req, env, _ctx) {
    const url = new URL(req.url);
    const pathname = url.pathname;

    if (pathname === "/health") {
      return new Response("OK", { status: 200 });
    }

    if (pathname === "/run") {
      if (env.RUN_KEY) {
        const key = url.searchParams.get("key");
        if (key !== env.RUN_KEY) return new Response("Forbidden", { status: 403 });
      }
      try {
        await runChecks(env);
        return new Response("Run OK", { status: 200 });
      } catch (e) {
        return new Response("Run error: " + (e?.message || String(e)), { status: 500 });
      }
    }

    return new Response("Use /run ou aguarde o cron.", { status: 200 });
  },
};

export {
  runChecks,
  isActiveFromPage,
  mapLimited,
  getUrlFromPage,
  cleanId,
  normalizeUrl,
  checkUrl,
};
