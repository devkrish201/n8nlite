# n8n-lite

A lite n8n-style workflow automation tool that runs in **well under 250MB** — in fact
the whole app is a few KB. No `npm install`, no database, no build step: just Node.js 18+ stdlib.

> This is a from-scratch lite reimplementation, not a stripped copy of the upstream
> n8n monorepo (which is several GB and cannot fit 250MB even pruned). Workflow JSON
> (`nodes` + `connections`) follows the n8n shape, so concepts transfer.

## Run

```bash
node server.js          # or double-click start.bat (Windows)
# open http://localhost:5678
```

Port: `PORT` env var (default `5678`, same as n8n). Everything lives in this folder;
workflows + executions are stored in `db.json` (created on first run, capped at 100
executions so it stays tiny).

## Node types

| Type | Parameters | Notes |
|---|---|---|
| `manualTrigger` | — | Run from the UI / Execute button |
| `webhookTrigger` | `path` | `POST /webhook/<path>` (workflow must be Active). Body fields become `$json` |
| `scheduleTrigger` | `intervalSeconds` | Runs every N seconds while Active (default 60); first run ~1s after server start |
| `httpRequest` | `method`, `url`, `headers`, `body` | Response JSON becomes `$json`, plus `__statusCode` |
| `set` | `assignments: [{key, value}]` | Dotted keys (`a.b`) nest. Value starting with `=` is a JS expression |
| `if` | `condition` | JS expression over `$json`/`$input`. Output 0 = true branch, output 1 = false branch |
| `code` | `code` (or `jsCode`) | JS body with `$input` (all items), `$json` (first item), `$item`. `return` items or objects |

Expressions anywhere in string parameters:

- `{{ $json.name }}` — interpolation (whole-string form preserves number/object type)
- `= $json.amount + 1` — `=` prefix in Set values evaluates as JS

## Workflow format (same idea as n8n)

```json
{
  "name": "Example: Manual -> Set -> Code",
  "active": false,
  "nodes": [
    { "id": "1", "name": "Manual Trigger", "type": "manualTrigger", "parameters": {} },
    { "id": "2", "name": "Set Greeting", "type": "set",
      "parameters": { "assignments": [{ "key": "greeting", "value": "Hello {{ $json.name || \"world\" }}" }] } }
  ],
  "connections": { "Manual Trigger": { "main": [[{ "node": "Set Greeting" }]] } }
}
```

## API

| Method | Route |
|---|---|
| `GET/POST` | `/api/workflows` |
| `GET/PUT/DELETE` | `/api/workflows/:id` |
| `POST` | `/api/workflows/:id/execute` body `{data}` or `{inputItems}` |
| `POST` | `/api/workflows/:id/toggle` body `{active}` |
| `GET` | `/api/executions?workflowId=&limit=` |
| any | `/webhook/<path>` |
| `GET` | `/healthz` |

Example webhook:

```bash
curl -X POST http://localhost:5678/webhook/myhook -H "Content-Type: application/json" -d '{"msg":"hi"}'
```

## Deploy on Render (free)

Render deploys from a **GitHub repo**, so first push this folder:

```bash
git init && git add . && git commit -m "n8n-lite"
# create an empty repo on github.com, then:
git branch -M main
git remote add origin https://github.com/<YOUR-USERNAME>/n8n-lite.git
git push -u origin main
```

Then either way:

**Option A — Blueprint (recommended):** render.com → **New → Blueprint** → select the repo.
It reads `render.yaml` in this folder and asks for `KEEP_ALIVE_URLS` (see below).

**Option B — manual Web Service:** render.com → **New → Web Service** → connect the repo, with:

| Setting | Value |
|---|---|
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `node server.js` |
| Instance Type | Free |
| Root Directory | *(blank — files are at the repo root)* |

Render sets `PORT` automatically; the server already listens on `process.env.PORT`.
Health check path: `/healthz`. Your URL will look like `https://n8n-lite.onrender.com`.

### Keep Render URLs awake (ping every 5 minutes, multiple URLs)

Set the env var **Settings → Environment** (or when the Blueprint asks) to one URL —
or a **comma-separated list for many URLs, one workflow each**:

```
KEEP_ALIVE_URLS = https://app1.onrender.com, https://app2.onrender.com/healthz, https://app3.onrender.com
```

On boot the server auto-creates one **active** workflow per URL
(`Keep-alive: <hostname>`: `scheduleTrigger` with `intervalSeconds: 300` →
`httpRequest` GET that URL). First ping fires ~1s after boot, then every 5 min —
well inside Render's 15-min idle spin-down, so those services stay awake. Because they are
synced from the env var on every boot, they survive Render wiping `db.json`; removing a URL
from the env var removes its workflow on next boot. URLs without a scheme get `https://`
prepended. The old single `KEEP_ALIVE_URL` var still works and is merged in.
Workflows named `Keep-alive: …` are auto-managed — don't create your own with that prefix.
(Use `/healthz` if the other service is also this app; otherwise use its root URL.
You can also build the same 2-node workflow by hand in the UI.)

**Self-ping (automatic):** the service also pings *itself* every 5 minutes — no config
needed. On Render it uses the `RENDER_EXTERNAL_URL` env var Render sets automatically
(locally: set `SELF_URL=http://localhost:5678`). Once awake (deploy, restart, or any visit),
this prevents its own 15-min idle spin-down, which in turn keeps the other URLs' pings going.

### Honest limits on the free plan

- **A sleeping service cannot ping — but self-ping prevents the sleep.** If *n8n-lite
  itself* is on the free plan it would spin down after 15 min idle and its scheduler would
  stop. The automatic self-ping (above) resets that timer every 5 minutes, so once the
  service is awake (deploy/restart/any visit) it stays awake and keeps pinging the other
  URLs. Belt-and-braces option: also use an external free cron (cron-job.org or UptimeRobot,
  every 5 min) hitting this service's URL, in case the instance is ever recycled while asleep.
- **Filesystem is ephemeral on free Render.** `db.json` (your workflows/executions) is lost
  on restart/redeploy. The keep-alive workflows return via `KEEP_ALIVE_URLS`; other
  workflows must be re-created, unless you upgrade to a paid plan with a persistent disk.

## Test

```bash
npm test   # engine branches, HTTP node (against /healthz), API + webhook end-to-end
```

## Security — read this

No auth is built in. The `code` node executes JavaScript by design (same as n8n), the
other nodes can call any URL, and anyone who can reach the port can run workflows.
**Run it locally / on your own machine only. Do not expose port 5678 to the internet.**

## What was skipped (to stay under 250MB)

Drag-and-drop canvas (editor is a JSON textarea, like n8n's raw view), Postgres/SQLite
(`db.json` instead), auth/users, credential vault, 400+ node library, queue workers.
Add them only if you actually need them.
