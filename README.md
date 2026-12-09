# p2pAI

Peer-to-peer LLM inference marketplace. Idle Apple Silicon Macs run open-weight models locally
(Ollama or MLX) and sell them through one **OpenAI-compatible API** (`/v1/chat/completions` with
streaming + usage, `/v1/models`). Architecture, rules and roadmap: see [CLAUDE.md](CLAUDE.md).

```
orchestrator/         OpenAI API, host registry, routing, failover, verification, usage ledger
                      (SQLite locally, Supabase Postgres when DATABASE_URL is set)
host-agent/           CLI for hosts: hardware detect, idle gating, outbound WebSocket, local inference
web/                  Next.js + Tailwind + Supabase Auth: landing, Host and Buyer dashboards
shared/               Wire protocol, key hashing, pricing (shared by all of the above)
supabase/migrations/  Postgres schema + Row Level Security (001_init.sql, then 002–004 in order)
```

There are two ways to run it:

- **Local mode** (the quick start below): SQLite, dev secrets from `.env`, no accounts. Takes about 2 minutes.
- **Supabase mode** ([Phase 2 setup](#phase-2-supabase-accounts-postgres-ledger-dashboards)): real user accounts,
  per-user join tokens and API keys, a Postgres ledger, and the web dashboards. Everything stays on free tiers.

## Quick start: run the network and connect your Mac as Node #1

**You need:** Node.js ≥ 22.13 (`node -v`) and git. On a Mac: `brew install node`.
All commands run from the repo root.

### 1. Install and generate secrets

```bash
npm install
npm run setup        # writes .env with a random buyer API key, host join token and admin token
```

### 2. Get a local model on the Mac

**Option A: Ollama (simplest)**

```bash
brew install ollama          # or the app from https://ollama.com
ollama serve &               # skip this if the Ollama menu-bar app is already running
ollama pull llama3.2:3b      # ~2 GB; any chat model works
```

Ollama `:cloud` tags (e.g. `gpt-oss:120b-cloud`) run remotely on ollama.com, so the agent and `doctor` ignore them unless you
list them explicitly in `--models`. Pull a local model to sell your own machine's inference.

**Option B: MLX (fastest on Apple Silicon)**

```bash
python3 -m pip install mlx-lm
mlx_lm.server --model mlx-community/Llama-3.2-3B-Instruct-4bit --port 8080
```

### 3. Start the orchestrator (terminal 1)

```bash
npm run orchestrator
```

It listens on `http://localhost:8787` (API) and `ws://localhost:8787/ws/host` (hosts).

### 4. Connect your Mac as Node #1 (terminal 2)

```bash
npm run agent -- --backend ollama                                       # Option A
npm run agent -- --backend mlx --backend-url http://127.0.0.1:8080      # Option B
```

On the same machine the agent reads `P2P_JOIN_TOKEN` from `.env`. On first connect the orchestrator
gives the node an ID and secret, which the agent saves to `~/.p2pai/identity.json`.
The orchestrator then runs a **verification benchmark**. Wait for this line in terminal 1:

```
INFO  node verified {"nodeId":"node_…","model":"llama3.2:3b","tps":"…"}
```

The first benchmark includes loading the model, so it can take up to a minute. Requests sent
before the first verification finishes get `404 model_not_found`: only verified nodes are listed and routed to.

### 5. Send a live streaming request (terminal 3)

```bash
KEY=$(npm run -s env:get P2P_DEV_API_KEY)
curl -N http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"llama3.2:3b","stream":true,"stream_options":{"include_usage":true},
       "messages":[{"role":"user","content":"Write a haiku about idle laptops."}]}'
```

For MLX, use `"model":"mlx-community/Llama-3.2-3B-Instruct-4bit"`. Run `curl http://localhost:8787/v1/models` to see the exact IDs.

You should see `data: {…"delta":{"content":"…"}…}` chunks arrive one by one, then a
`finish_reason:"stop"` chunk, then a usage chunk (`prompt_tokens`, `completion_tokens`), then `data: [DONE]`.

Without streaming:

```bash
curl http://localhost:8787/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"llama3.2:3b","messages":[{"role":"user","content":"Say hi"}]}'
```

### 6. Check the ledger

```bash
ADMIN=$(npm run -s env:get P2P_ADMIN_TOKEN)
curl -s http://localhost:8787/admin/ledger   -H "Authorization: Bearer $ADMIN"   # tokens credited per node
curl -s http://localhost:8787/admin/nodes    -H "Authorization: Bearer $ADMIN"   # live state, verification, tok/s
curl -s http://localhost:8787/admin/requests -H "Authorization: Bearer $ADMIN"   # recent requests + usage
curl -s http://localhost:8787/admin/metrics  -H "Authorization: Bearer $ADMIN"   # uptime, latency, throughput per model
```

The SQLite file is at `orchestrator/data/p2pai.sqlite`. You can open it with `sqlite3`, or any SQLite viewer.

### 7. (Optional) Dashboard

```bash
npm run web          # http://localhost:3000 — landing page shows live hosts and models
```

The Host and API dashboards need accounts. See [Phase 2 setup](#phase-2-supabase-accounts-postgres-ledger-dashboards).

---

## Phase 2: Supabase (accounts, Postgres ledger, dashboards)

Everything here uses the **Supabase Free** plan and runs the web app locally (Vercel Hobby comes in Phase 3).
The orchestrator switches to Postgres automatically as soon as `DATABASE_URL` is set.

### 1. Create the project and apply the schema

1. Go to https://supabase.com/dashboard, click **New project** (Free plan), and save the database password.
2. Open **SQL Editor → New query**. Paste the entire contents of
   [`supabase/migrations/001_init.sql`](supabase/migrations/001_init.sql) and click **Run**. It should report "Success. No rows returned".
   This creates `profiles`, `nodes`, `join_tokens`, `api_keys`, `requests`, `usage_ledger` (plus
   `node_events`, `benchmarks` and the `host_node_stats` view) with Row Level Security enabled.
3. Under **Authentication → Sign In / Providers → Email**: leave Email enabled and **turn off "Confirm email"**.
   Supabase's built-in mailer only delivers to your project's team members. If you want confirmation emails,
   configure custom SMTP first.
4. Under **Authentication → URL Configuration**: set **Site URL** to `http://localhost:3000` and add
   `http://localhost:3000/auth/confirm` to **Redirect URLs**.

### 2. Root `.env` (orchestrator)

In Supabase, click **Connect** (top bar), choose **Session pooler**, and copy the URI. Add it to the root `.env`:

```bash
DATABASE_URL=postgresql://postgres.YOUR-PROJECT-REF:YOUR-DB-PASSWORD@aws-0-REGION.pooler.supabase.com:5432/postgres
DATABASE_SSL=require
```

Use the Session pooler (port 5432), not the "Direct connection". The direct host is IPv6-only on the free plan.

### 3. `web/.env.local` (dashboard)

```bash
cp web/.env.example web/.env.local
```

Fill in the values. Both are public and safe in the browser:

| Variable | Where to find it |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Project Settings → Data API → Project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Project Settings → API Keys → Publishable key. Older projects show an "anon" key; set `NEXT_PUBLIC_SUPABASE_ANON_KEY` instead. |
| `NEXT_PUBLIC_ORCHESTRATOR_URL` | `http://localhost:8787`, or `http://<this-PC's-LAN-IP>:8787` so commands copied from the dashboard work on other machines |

Never put the `service_role` / secret key in the web app. It isn't needed: the dashboards run entirely under the signed-in user's RLS policies.

### 4. Run it

```bash
npm run orchestrator     # logs: store ready {"kind":"postgres"}
npm run web              # http://localhost:3000
```

1. Open http://localhost:3000, click **Sign in → Create an account**, and sign up.
2. **Host** dashboard: click **Generate join token** and copy the setup command it shows. Run that command on your Mac.
   The machine shows up in the table within seconds, as *online · verifying* and then *online · verified*.
   - **Your Phase 1 Mac:** the command passes the new token with `--join-token`, which overrides the old
     `P2P_JOIN_TOKEN` in the Mac's `.env`. The Mac enrolls as a new node owned by your account. You can delete
     `P2P_JOIN_TOKEN` from the Mac's `.env` afterwards.
3. **API** dashboard: click **Create API key**, copy the key, and run the curl playground snippet:

   ```bash
   export P2P_API_KEY=sk-p2p-...     # the key you just created
   ```

   The request appears under **Recent requests** with its token counts and cost. The tokens served and the
   earnings show up on the Host dashboard.

### How keys, tokens and money work

- **Join tokens** (`jt-p2p-…`) and **API keys** (`sk-p2p-…`) are 256-bit random values. They are generated server-side and shown **once**;
  only their SHA-256 hash is stored. Join tokens expire after 30 days and can be revoked. Expiry or revocation only blocks
  *new* enrollments, because each enrolled machine authenticates with its own node secret.
- Every node belongs to the user whose join token enrolled it, and every request belongs to the owner of the API key used.
- `usage_ledger` gets one row per node attempt: prompt and completion tokens, model, node, `cost_microcents` (buyer)
  and `payout_microcents` (host). Requests that fail before reaching any node also get a row, with no node.
  Money is stored as integer micro-cents (1 USD = 100,000,000).
- Price tiers are in [`shared/src/pricing.ts`](shared/src/pricing.ts). Small models (≤ 5 GB of weights) cost $0.02 / $0.06 per 1M
  input/output tokens. Hosts earn 80%. The buyer pays for the prompt once; if a request fails over, both hosts are paid for their own work.
- **RLS:** users can read only their own nodes, tokens, keys, requests and ledger rows. Secret hashes and the
  other party's user id are never readable. Only the orchestrator, using the database owner role, writes the ledger.
  These rules are covered by tests (`orchestrator/test/rls.test.ts`).

### Free-tier notes

Supabase pauses free projects after about a week with no activity. Restore it from the dashboard. A running
orchestrator keeps it active. The 500 MB database limit means about 2–3M ledger rows; daily roll-ups are planned
for Phase 3.

### Local mode still works

Remove or comment out `DATABASE_URL` to go back to SQLite. On boot, the dev key and dev join token from `.env` are seeded
as belonging to the user `local-dev`. For headless setups, `POST /admin/join-tokens` and `POST /admin/keys` with
`{"userId": "...", "label": "..."}` (admin token required) mint secrets for any user id.

---

## Phase 3: deploy ($0: Oracle Cloud + Cloudflare Tunnel + Vercel)

```
Vercel Hobby (web/) ──► https://api.YOURDOMAIN.com ◄── Cloudflare Tunnel ◄── Oracle Always Free VM (orchestrator, systemd)
                                ▲                                                        │
              host agents: wss://api.YOURDOMAIN.com/ws/host                    Supabase Postgres (free)
```

### Orchestrator → Oracle Cloud VM

Follow **[deploy/ORACLE_CLOUD.md](deploy/ORACLE_CLOUD.md)**. It has copy-paste commands for every step:

- Node 26 LTS on Ubuntu ARM64, clone, `npm run build -w orchestrator`.
- `.env` with `P2P_HOST=127.0.0.1`, the systemd unit ([deploy/p2pai-orchestrator.service](deploy/p2pai-orchestrator.service)).
- `cloudflared`: a quick tunnel for testing, a named tunnel for a custom domain.
- Updates.

Production behaviour:

| Concern | What the orchestrator does |
|---|---|
| Cloudflare's ~100 s idle WebSocket cutoff | Pings every host every 20 s. Agents ping too and drop a socket that has been silent for 50 s, then reconnect with exponential backoff and jitter. |
| Restarts (`systemctl restart`) | On SIGTERM/SIGINT: `/health` returns 503, new completions get 503, in-flight completions drain (up to `P2P_SHUTDOWN_GRACE_MS`). Then host sockets close with code 1012 (agents reconnect in about 1–2 s), followed by the HTTP server and the Postgres pool. Exits 0. |
| Health | `GET /health` runs `select 1` against the DB (with a timeout). It returns 200 `{"ok":true,"db":{"ok":true,...}}`, or 503 `db_unavailable` / `shutting_down`. Driver errors are logged, never returned. |
| CORS | The OpenAI-compatible API (`/v1/*`) answers every origin (`Access-Control-Allow-Origin: *`, preflight allows `Authorization`, `Content-Type` and SDK headers, exposes `Retry-After`): keys are bearer tokens, not cookies, so browser apps can call it. Every other route (`/health`, `/network/*`, `/admin/*`) follows `P2P_CORS_ORIGIN`: a comma-separated allow-list, or `*` (the default). |
| Cloudflare's 100 s wait for a response | Streams send SSE keepalives. A non-streaming request still running after `P2P_NONSTREAM_KEEPALIVE_MS` (60 s) is sent its `200` early, then a newline every 15 s until the JSON body (valid JSON: leading whitespace is allowed), so it never becomes a 524 HTML page. An error after that point arrives as an OpenAI error body with status 200. |
| Proxy headers | `X-Forwarded-For`, `X-Forwarded-Proto` and `CF-Connecting-IP` are trusted only from loopback, i.e. cloudflared on the same VM (`P2P_TRUST_PROXY`). |

### Web → Vercel Hobby

1. Go to https://vercel.com/new and import the GitHub repo.
2. Set **Root Directory** to `web`. Leave "Include files outside the root directory" enabled (the default).
   Framework: Next.js (auto-detected). [`web/vercel.json`](web/vercel.json) runs `npm ci` at the monorepo root,
   so the `@p2pai/shared` workspace resolves. No other build settings are needed.
3. **Environment Variables** checklist (Production and Preview):

   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_SUPABASE_URL` | `https://YOUR-PROJECT-REF.supabase.co` |
   | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_...` (or `NEXT_PUBLIC_SUPABASE_ANON_KEY` on older projects) |
   | `NEXT_PUBLIC_ORCHESTRATOR_URL` | `https://api.YOURDOMAIN.com`. Use the `https://` form: the Host Dashboard converts it to `wss://` for the agent's `--orchestrator` flag, and the buyer curl and SDK snippets keep `https://`. |
   | `NEXT_PUBLIC_AGENT_REPO_URL` | optional; defaults to this repo |
   | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_5` … `STRIPE_PRICE_100`, `SUPABASE_SERVICE_ROLE_KEY` | for credit packs, see [Stripe credit packs](#stripe-credit-packs) below. Server-only: never prefix them with `NEXT_PUBLIC_`. |

   The Supabase service-role / secret key is used by one route only, the Stripe webhook, to call
   `credit_user_from_stripe()`. Every dashboard query still runs under the signed-in user's RLS session.
4. Click **Deploy**. `NEXT_PUBLIC_*` values are inlined at build time, so redeploy after you change them.
5. In Supabase, open **Authentication → URL Configuration**. Set **Site URL** to `https://YOUR-APP.vercel.app` and add
   `https://YOUR-APP.vercel.app/auth/confirm` to **Redirect URLs**.
6. On the VM, set `P2P_CORS_ORIGIN=https://YOUR-APP.vercel.app` in `/opt/p2pai/.env`, then run `sudo systemctl restart p2pai-orchestrator`.
   (This limits `/health`, `/network/*` and `/admin/*`; the `/v1/*` API is open to every origin.)

To check the same build locally: `npm ci && npm run build -w web`.

### Stripe credit packs

Buyers prepay with Stripe Checkout: **$5, $10, $25, $50 and $100** packs on the Buyer Dashboard ($25 is highlighted).
Stripe has no monthly fee; it takes about 2.9% + 30¢ from each purchase, which is ~45% of the network's margin on a
$5 pack but ~17% on $100, so larger packs are worth offering. A pack appears only if its `STRIPE_PRICE_*` is set.
Do everything in **test mode** first.

1. **Schema:** paste [`supabase/migrations/002_stripe_credits.sql`](supabase/migrations/002_stripe_credits.sql) into
   Supabase → SQL Editor → Run (after `001_init.sql`; safe to re-run). It adds `credit_balances` (micro-cents),
   `stripe_payments` (one row per Checkout Session) and `credit_user_from_stripe()`, which only the service role can call.
2. **Prices:** Stripe Dashboard → Product catalog → Add product, e.g. "p2pAI credits", with **one-time** USD prices of
   exactly $5, $10, $25, $50 and $100. Copy their ids (`price_...`) into `STRIPE_PRICE_5`, `_10`, `_25`, `_50`, `_100`.
3. **API key:** Developers → API keys → Secret key (`sk_test_...`) → `STRIPE_SECRET_KEY`.
4. **Webhook:** Developers → Webhooks → Add destination → endpoint `https://YOUR-APP.vercel.app/api/stripe/webhook`,
   events `checkout.session.completed` and `checkout.session.async_payment_succeeded`. Copy its signing secret
   (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
5. **Service key:** Supabase → Project Settings → API Keys → `service_role` (or a secret key, `sb_secret_...`) →
   `SUPABASE_SERVICE_ROLE_KEY`.
6. Add all five to Vercel (Production; Preview too if you test there) and redeploy. Buy a pack with card
   `4242 4242 4242 4242`, any future date and any CVC. The balance updates within seconds of the redirect back.

How it is kept honest: the checkout route takes the user from the Supabase session and the price from server env (the
browser only sends `"5"` or `"10"`). The webhook verifies Stripe's signature over the raw body, credits only paid USD
sessions whose `metadata.credits_cents` is a known pack and does not exceed `amount_total`, and the database function is
idempotent on the Checkout Session id, so Stripe's retries never double-credit.

Local testing: put the same variables in `web/.env.local`, then forward webhooks with the free Stripe CLI:
`stripe listen --forward-to localhost:3000/api/stripe/webhook` (it prints the `whsec_...` to use locally).

### How credit is spent

Run [`003_starter_credits.sql`](supabase/migrations/003_starter_credits.sql) and then
[`004_credit_spending.sql`](supabase/migrations/004_credit_spending.sql) in the SQL Editor (both safe to re-run; re-run 004
whenever you re-run 003). The orchestrator refuses to start against a database without 004.

- Every new account gets **$1.00 of starter credit**, tracked separately as `credit_balances.promo_microcents`.
- A request needs a balance above zero to start; otherwise it gets **402** `insufficient_quota` (OpenAI error shape)
  and no host is used. Its attempts are priced as they end and debited together, once, when the request ends,
  starter credit first.
- **Failed requests are free.** A request that ends in an error (every host failed, or hosts refused it) is not debited
  and pays no host, even if a host streamed part of an answer first. An attempt that produced no text (timed out before
  its first token, dropped, answered "busy") costs nothing and earns nothing, so stalling never pays. A buyer who
  disconnects pays for what was generated until then.
- While a request runs, its worst-case cost is held against the balance, so many requests at once can't spend more than
  the account has. When the balance is low, `max_tokens` is lowered to what it can pay for (the reply ends with
  `finish_reason: "length"`); if it can't pay for even one token, the request gets 402.
- Hosts are paid 80% only of work the buyer paid for with **bought** credit. Work paid for with starter credit or
  overdraft is recorded in `usage_ledger` with `payout_microcents = 0`, so free signups can't be turned into cash.
- A buyer whose request lands on **their own machine** pays nothing and the machine earns nothing.

In SQLite mode (local dev) the dev user starts with $100 of bought credit. Users you mint with `npm run key:create`
start at $0, so their requests get 402 until they have a balance.

### Rate limits and key spend limits

Run [`007_key_spend_limits.sql`](supabase/migrations/007_key_spend_limits.sql).

- **Per key:** `P2P_RATE_LIMIT_RPM` requests per minute (default 120), shared by every POST: chat completions, file
  uploads and batch creation. Above it: 429 `rate_limit_exceeded` with a `Retry-After` header (the OpenAI SDKs retry
  these automatically).
- **Per account:** `P2P_MAX_CONCURRENT_PER_USER` requests running at once (default 8), 429 with `Retry-After: 2`. Batch
  API work doesn't count. A 503 (no free host, or restarting) carries `Retry-After: 5`.
- **Batch storage per account:** `P2P_BATCH_MAX_STORAGE_BYTES` (default 25 MB) of batch files, inputs and results
  together. An upload or batch over it gets 400 `storage_limit_exceeded`; a running batch whose results fill it stops
  with that error.
- **Spend limit per key:** buyers set it on the API dashboard when creating a key, or later in the keys table (empty = no
  limit). The dashboard shows what each key has spent. A key at its limit gets 402 `key_spend_limit_reached`, and its
  batches stop. Useful for keys given to scripts, teammates or client apps, and it caps the damage of a leaked key.

### Host earnings as API credit

Run [`005_host_earnings.sql`](supabase/migrations/005_host_earnings.sql). The Host Dashboard then shows earnings available to
convert and a **Convert to API credit (+25%)** button: $1.00 earned becomes $1.25 of credit. The $1.00 is bought credit; the
$0.25 bonus is starter credit (spendable, never paid out again). Cash payouts (Stripe Connect) are not built yet; when they
are, they start at $25, because Stripe Connect charges the platform $2 per monthly active account plus 0.25% + 25¢ per payout.

### Per-model prices, vetted hosts, Batch API

Run [`006_trusted_hosts_and_batches.sql`](supabase/migrations/006_trusted_hosts_and_batches.sql).

- **Per-model prices.** By default a model is priced by its weight size. Set your own price for a model (for example a
  rare community fine-tune nobody else serves) in the root `.env`, in USD per 1M tokens:
  `P2P_MODEL_PRICES={"my-org/rare-70b": {"prompt": 0.5, "completion": 1.5}}`. `GET /v1/models` shows every model's price in
  OpenRouter's `pricing` format, plus `p2p.batch_pricing`.
- **Vetted hosts (`:trusted`).** After vetting a host, flag its node:
  `curl -X POST -H "Authorization: Bearer $P2P_ADMIN_TOKEN" http://localhost:8787/admin/nodes/<node-id>/trust` (`/untrust` to undo).
  Buyers then request `<model>:trusted` (for example `llama3.2:3b:trusted`) to run only on flagged nodes, at 2x the price;
  the host keeps 70%. Vetting itself (identity check, agreement, uptime record) is your process; the code only routes and prices.
- **Batch API.** OpenAI-compatible: upload a JSONL file to `POST /v1/files` (`purpose=batch`), then
  `POST /v1/batches` with `endpoint: "/v1/chat/completions"` and `completion_window: "24h"`. It costs half the normal
  price and runs only on idle hosts. Poll `GET /v1/batches/:id`, download `GET /v1/files/:output_file_id/content`, or
  `POST /v1/batches/:id/cancel`. Works with the OpenAI SDKs' `files.create` / `batches.create`. Limits: 5 MB and 10,000
  requests per file, 25 MB stored per account; batches and files are deleted after 7 days.

### Service metrics and the OpenRouter provider feed

OpenRouter measures every provider itself and routes less traffic to one below 95% uptime, so the orchestrator measures
the same numbers first, per model, over the last 5 minutes, hour and day:

- **Uptime**: successful requests out of successes plus failures. 5xx, mid-stream errors and a 404 for a model that was
  being served are failures. Buyer errors (400, 402) don't count, and 429s (a busy grid included) are counted apart.
- **Latency**: time from the request arriving to the first token (waiting for a free host included).
- **Throughput**: completion tokens per second over the whole request, as OpenRouter computes it.
- **Availability**: share of minutes in which a verified host served the model (no traffic needed).

`GET /network/metrics` is public: rates only, and `null` until a window has 20 requests. `GET /admin/metrics` adds the request
counts. Metrics live in memory and start again after a restart.

`GET /network/openrouter/models` is the model feed OpenRouter polls (its provider format, `schema_version` 2.4), priced
like `/v1/models`. Choose which models to offer and give OpenRouter the ids it needs in the root `.env`:
`P2P_OPENROUTER_MODELS={"qwen3.5:9b": {"slug": "qwen/qwen3.5-9b", "huggingFaceId": "Qwen/Qwen3.5-9B", "contextLength": 32768}}`
(also `name`, `maxOutputTokens`, `quantization`). Unset, every served model is listed.

### API hardening (before external traffic)

Run [`008_api_hardening.sql`](supabase/migrations/008_api_hardening.sql) after 007 (safe to re-run). Deploy the web
app after applying it: the API dashboard reads its 30-day totals from the new view.

- A revoked API key can never be restored, even by its owner through the Data API (a trigger refuses it).
- `buyer_usage_30d`: the dashboard's Requests / Tokens / Spend (30 days), summed in SQL instead of from at most 1000 rows.
- An index on `batch_files (user_id)` for the per-account storage check.

Buyer-facing error messages are always written by the orchestrator. A host's own error text (which can name its LAN
addresses) goes only to the logs and the operator-only `usage_ledger.error`. A host that calls a request invalid gets a
second opinion: if another host serves it, the refusing host gets a failure strike; if a second host refuses too, the
buyer gets 400 `invalid_request` and nobody gets a strike (so bad requests can't push honest hosts into cooldown).

Public API reference for buyers: `/docs` on the web app (base URL, SDK examples, limits, errors, supported features).

---

## Windows (PowerShell) equivalents

Steps 1, 3, 4 and 7 are the same commands. For steps 5 and 6:

```powershell
$KEY = npm run -s env:get P2P_DEV_API_KEY
curl.exe -N http://localhost:8787/v1/chat/completions -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{\"model\":\"llama3.2:3b\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"Hello\"}]}'
```

```powershell
$ADMIN = npm run -s env:get P2P_ADMIN_TOKEN
curl.exe -s http://localhost:8787/admin/ledger -H "Authorization: Bearer $ADMIN"
```

## Orchestrator on one machine, Mac on another (LAN)

The orchestrator binds `0.0.0.0:8787`. On the Mac, after `npm install`:

```bash
npm run agent -- --backend ollama \
  --orchestrator ws://<orchestrator-ip>:8787 \
  --join-token <P2P_JOIN_TOKEN from the orchestrator machine's .env>
```

The Mac only makes outbound connections. It needs no open ports and no router changes. On Windows,
allow Node.js through the firewall on private networks the first time it asks.

## Try without a GPU / model (mock backend)

```bash
npm run agent -- --backend mock --identity-file /tmp/node1.json   # serves "mock-echo", which echoes your prompt
```

Each `--identity-file` is a separate node. Without one, a second agent on the same machine reuses
`~/.p2pai/identity.json` and replaces the first agent's connection.

**Failover demo.** Start a second agent that crashes partway through any prompt containing `CRASH_ME`.
Give it a separate identity so it enrolls as its own node:

```bash
npm run agent -- --backend mock --mock-tps 200 --mock-crash-trigger CRASH_ME --identity-file /tmp/node2.json --name crashy
```

Send `"model":"mock-echo"` with `CRASH_ME one two three four five six` in a streaming request.
The fast node usually gets the request, dies after 5 tokens, and the other node picks up from
where it stopped. The client still receives one unbroken completion. `/admin/requests/<id>`
shows two ledger entries. The crashed node is credited only for the 5 tokens it delivered.

## Host agent options

```bash
npm run agent -- --help
npm run agent -- detect                  # print detected chip/RAM/GPU, backend models, idle state
npm run agent -- --require-idle 5        # only accept jobs after 5 min without keyboard/mouse input
npm run agent -- --models llama3.2:3b    # serve only specific models (also the only way to serve an Ollama :cloud tag)
npm run agent -- --max-concurrency 2     # parallel jobs (if RAM allows)
npm run agent -- --allow-battery         # MacBooks pause on battery by default
npm run agent -- --backend vllm --tools on   # offer tool calling on a server started with tool-call parsing
```

## Tests

```bash
npm run typecheck
npm test        # e2e (real orchestrator + mock agents, incl. stalled/failing/refusing hosts), store contract on
                # SQLite AND Postgres, RLS policies (incl. Stripe credit function), key hashing, pricing, Stripe
                # webhook checks, anti-spoofing math, CORS / proxy headers, OpenAI API layer (DB failures,
                # keepalive, Retry-After), https→wss conversion, dashboard snippets, /health DB status, graceful shutdown
npm run build   # all workspaces (tsc, orchestrator bundle → dist/index.mjs, next build)
```

Postgres tests use [PGlite](https://pglite.dev), which is real Postgres compiled to WASM and runs in-process. They apply every
file in `supabase/migrations/` exactly as written, so you don't need a Supabase project or Docker to run them.

## What's implemented (Phases 1–3)

| Area | Behaviour |
|---|---|
| API | `/v1/models` and `/v1/chat/completions` (stream and non-stream), with OpenAI tool calling (`tools`, `tool_choice`, `parallel_tool_calls`) on hosts that offer it. OpenAI error envelope. `stream_options.include_usage`. Usage is also attached to the final chunk. SSE keepalives during cold model loads; whitespace keepalive for non-streaming requests past 60 s. `Retry-After` on every 429 and 503. `/v1/*` open to every browser origin. Failed requests are free. |
| Auth | Supabase email/password accounts. Buyer API keys and host join tokens belong to a user and are stored as SHA-256 hashes. Hosts enroll once with a join token, then authenticate with their node ID and secret. |
| Routing | Picks the node with the fewest active jobs, then the highest measured tok/s. When every host is busy, a new request gets `429 no_capacity` with `Retry-After` at once (`P2P_QUEUE_TIMEOUT_MS`, default 0, makes it wait instead). A failover waits up to `P2P_FAILOVER_WAIT_MS` (default 15 s) for another host; a request that loses a freed slot to another one keeps waiting. |
| Failover | First-token and stall timeouts. If a node disconnects or errors, the request moves to another node and continues from the text already delivered (up to 3 attempts). If the client disconnects, the job is cancelled on the node. |
| Health | WebSocket pings, 10 s heartbeats, 35 s dead-node detection. Repeated failures put a node in cooldown, which ends automatically. Agents reconnect with backoff and jitter. On boot, the orchestrator cleans up state left by the previous run. Graceful SIGTERM drain. `/health` checks the DB. |
| Verification | Nonce-echo benchmark. tok/s is measured by the orchestrator, not reported by the host. Bandwidth-ceiling spoof detection, which quarantines the node. Re-verification every 6 h and whenever the node's model list changes. |
| Billing | Stripe Checkout prepaid packs ($5 to $100). Signed webhook, idempotent `credit_user_from_stripe()`, balance in `credit_balances` (micro-cents). Per-attempt debit, 402 at zero, starter credit never paid out. Hosts can convert earnings to credit (+25%). |
| Pricing | Size tiers, per-model overrides (`P2P_MODEL_PRICES`), `:trusted` premium route (2x, 70% to host), Batch API at half price on idle hosts. |
| Ledger | `usage_ledger`: one row per node attempt, with buyer cost and host payout in micro-cents. The usage counts that hosts report are capped by what the orchestrator can bound, and both the reported and credited counts are stored. SQLite or Postgres. |
| Host agent | Detects chip, RAM and GPU. Reads macOS idle time and battery state, and Windows idle time. Backends: Ollama, any OpenAI-compatible server (MLX, LM Studio, llama.cpp) and mock. Offers tool calling per model (`--tools auto\|on\|off`; auto = Ollama models whose capabilities list `tools`). Graceful drain on Ctrl+C. |

Not yet supported, and rejected with a clear 400 error naming the field in `param`: legacy `functions` / `function_call` (use `tools`), image inputs, `n > 1`,
JSON mode and structured outputs (`response_format` other than `text`), and `logprobs: true` / `top_logprobs`
(`logprobs: false` or `null` is accepted). Not available (404): `/v1/embeddings`, the Responses API (`/v1/responses`),
legacy `/v1/completions`, `GET /v1/models/{id}`. Buyers see the full list on `/docs`.
These are tracked in the CLAUDE.md roadmap.

## Troubleshooting

- **Dashboard shows "Orchestrator unreachable"** on Vercel: `NEXT_PUBLIC_ORCHESTRATOR_URL` must be the public `https://` tunnel URL
  (not localhost), and you have to redeploy after changing it.
- **`429 no_capacity`**: every node with the model is busy, paused (user active or on battery) or in cooldown. New requests
  don't wait (`P2P_QUEUE_TIMEOUT_MS`, default 0), so OpenRouter can send them to another provider and SDKs retry after
  `Retry-After`. Check `GET /admin/nodes` and look at `live.availability.reason`.
- **`503 upstream_failed`**: a host failed mid-request and no other host freed up within `P2P_FAILOVER_WAIT_MS` (15 s).
- **`404 model_not_found`**: the model ID must match exactly what `GET /v1/models` lists. A node that hasn't passed
  verification yet isn't listed.
- **Agent logs `backend unreachable`**: start Ollama or `mlx_lm.server`. The agent picks it up within 60 s, without a restart.
- **`invalid node credentials`** after wiping the DB: delete `~/.p2pai/identity.json`, or keep the join
  token configured so the agent re-enrolls automatically.
