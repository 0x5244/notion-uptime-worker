import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  isActiveFromPage,
  mapLimited,
  runChecks,
  cleanId,
  normalizeUrl,
} from "./index.js";

describe("isActiveFromPage", () => {
  it("defaults to Ativo checkbox and treats undefined as active", () => {
    const page = {
      properties: {
        Ativo: { checkbox: undefined },
      },
    };
    expect(isActiveFromPage(page, {})).toBe(true);
  });

  it("returns false when checkbox is unchecked", () => {
    const page = {
      properties: {
        Ativo: { checkbox: false },
      },
    };
    expect(isActiveFromPage(page, {})).toBe(false);
  });

  it("supports custom checkbox name", () => {
    const page = {
      properties: {
        Enabled: { checkbox: false },
      },
    };
    expect(isActiveFromPage(page, { NOTION_ACTIVE_PROP: "Enabled" })).toBe(
      false,
    );
  });
});

describe("normalize helpers", () => {
  it("cleans notion IDs while preserving valid hyphens", () => {
    const cleaned = cleanId("2999717f-9f14 80c3");
    expect(cleaned).toBe("2999717f-9f1480c3");
    expect(cleaned.includes(" ")).toBe(false);
  });

  it("normalizes URLs and rejects invalid ones", () => {
    expect(normalizeUrl("example.com")).toBe("https://example.com");
    expect(normalizeUrl("nota url")).toBe(null);
  });
});

describe("mapLimited", () => {
  it("respects concurrency limits", async () => {
    const items = [1, 2, 3, 4];
    let concurrent = 0;
    let maxConcurrent = 0;
    const results = await mapLimited(items, 2, async (value) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 5));
      concurrent -= 1;
      return value * 2;
    });

    expect(results).toEqual([2, 4, 6, 8]);
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });
});

describe("runChecks", () => {
  const originalFetch = globalThis.fetch;
  let fetchMock;

  afterEach(() => {
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    } else {
      delete globalThis.fetch;
    }
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    fetchMock = vi.fn(async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;

      if (
        url.startsWith("https://api.notion.com/v1/databases/") &&
        (init.method ?? "POST") === "POST"
      ) {
        const results = [
          {
            id: "active-page",
            properties: {
              URL: { url: "https://up.example.com" },
              Status: { select: { name: "Down" } },
              Ativo: { checkbox: true },
            },
          },
          {
            id: "inactive-page",
            properties: {
              URL: { url: "https://skip.example.com" },
              Status: { select: { name: "Down" } },
              Ativo: { checkbox: false },
            },
          },
          {
            id: "inactive-already-untracked",
            properties: {
              URL: { url: "https://skip2.example.com" },
              Status: { select: { name: "Untracked" } },
              Ativo: { checkbox: false },
            },
          },
        ];

        return new Response(
          JSON.stringify({ results, has_more: false }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (url === "https://up.example.com") {
        return new Response("OK", { status: 200, statusText: "OK" });
      }

      if (
        url.startsWith("https://api.notion.com/v1/pages/") &&
        (init.method ?? "GET") === "PATCH"
      ) {
        updateCalls.push({
          pageId: url.split("/").at(-1),
          body: JSON.parse(init.body),
        });
        return new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      throw new Error(`Unexpected fetch call to ${url}`);
    });

    globalThis.fetch = fetchMock;
    updateCalls = [];
  });

  let updateCalls = [];

  it("skips inactive monitors and marks them as Untracked", async () => {
    const env = {
      NOTION_TOKEN: "ntn_test_token",
      NOTION_DATABASE_ID: "2999717f9f1480c3",
      NOTION_VERSION: "2022-06-28",
    };

    await runChecks(env);

    const patchStatuses = updateCalls.map((u) => ({
      pageId: u.pageId,
      status: u.body.properties.Status.select.name,
      message:
        u.body.properties.Mensagem.rich_text[0]?.text?.content ?? null,
    }));

    expect(patchStatuses).toContainEqual({
      pageId: "active-page",
      status: "Up",
      message: "OK",
    });

    expect(patchStatuses).toContainEqual({
      pageId: "inactive-page",
      status: "Untracked",
      message: "Monitor desativado",
    });

    expect(patchStatuses.find((p) => p.pageId === "inactive-already-untracked")).toBeUndefined();
  });
});
