# Notion Uptime Worker

Cloudflare Worker that checks a list of monitors stored in Notion, updates their status, and optionally logs history entries whenever the status changes.

## 1. Prepare Notion
- Create a database called `Monitores` with the following properties:
  - `URL` (URL), `Status` (Select with `Up`, `Down`, `Unknown`, `Untracked`), `Código HTTP` (Number), `Latência (ms)` (Number), `Última verificação` (Date), `Mensagem` (Rich text), optional `Ativo` (Checkbox). Leaving `Ativo` unchecked will skip that monitor and the worker will automatically set its status to `Untracked`.
- (Optional) Create a second database for history entries. Add a relation back to `Monitores`, select/status/number/date fields matching `Status`, `Código HTTP`, `Latência (ms)`, and a title field to describe the event.
- Create an internal integration in Notion, give it access to both databases, and note its token (starts with `ntn_`).

## 2. Configure environment variables
- Copy `.dev.vars` and set:
  - `NOTION_TOKEN`: the integration token.
  - `NOTION_DATABASE_ID`: the ID of the `Monitores` database (copy from the URL and strip hyphens if needed).
- Optional: `NOTION_HISTORY_DATABASE_ID`, `NOTION_HISTORY_TITLE_PROP`, `NOTION_HISTORY_DATE_PROP`, `NOTION_ACTIVE_PROP` (override checkbox name if not `Ativo`), `RUN_KEY`, `CHECK_TIMEOUT_MS`, `MAX_PARALLEL_CHECKS`, `HISTORY_DEBUG`, `USER_AGENT`, `STRICT_2XX`.
- Keep `.dev.vars` out of version control (already ignored).

## 3. Install dependencies
```bash
npm install
```

## 4. Run automated tests
- Execute Vitest to ensure helpers and workflows behave as expected:
```bash
npm test
```

## 5. Run locally
- Install Wrangler if needed (`npm install -g wrangler`).
- Use the provided `wrangler.toml` and run:
```bash
wrangler dev --local
```
- Trigger a manual run at `http://127.0.0.1:8787/run` (add `?key=...` if `RUN_KEY` is set) or check health at `/health`.

## 6. Deploy to Cloudflare Workers
- Authenticate with Cloudflare (`wrangler login`).
- Update the route/zone in `wrangler.toml` to match your domain.
- Deploy:
```bash
wrangler deploy
```
- Configure a cron trigger in the Cloudflare dashboard or keep the one defined in `wrangler.toml` (`*/5 * * * *`).

## 7. Monitor & Extend
- Use Notion views, filters, and formulas to display uptime history or recent failures.
- Adjust throttling and timeout defaults in `src/index.js` to match your endpoints.
