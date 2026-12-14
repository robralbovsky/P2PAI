# CLAUDE.md — p2pAI

Autonomous, zero-upfront-cost peer-to-peer AI inference marketplace. Idle Apple Silicon Macs
(first) and later Windows/Linux GPUs sell local open-weight LLM inference through a single
OpenAI-compatible API. This file is the source of truth for architecture, rules and roadmap.
Read it before changing anything; update it when a decision changes.

---

## 1. Architecture

```
 Buyers / OpenRouter / dev tools                     Host machines (behind NAT)
 ───────────────────────────────                     ──────────────────────────
  POST /v1/chat/completions  ─┐                 ┌──  host-agent (Node CLI)
  GET  /v1/models            ─┤                 │     ├─ hardware detect (chip, RAM, GPU)
                              ▼                 │     ├─ idle / battery detect
                    ┌──────────────────┐  outbound WebSocket (wss)
                    │   orchestrator   │◄───────┘     └─ backend: Ollama | mlx_lm.server |
                    │  (Node + TS)     │                           any OpenAI-compat | mock
                    │  ─ OpenAI API    │
                    │  ─ node registry │        web (Next.js on Vercel)
                    │  ─ router        │◄────── host earnings + buyer key dashboards
                    │  ─ failover      │
                    │  ─ verification  │
                    │  ─ ledger        │──► Store interface ─► SqliteStore   (no DATABASE_URL)
                    └──────────────────┘                    └► PostgresStore (DATABASE_URL → Supabase)
                                                                     ▲ RLS (user's JWT)
                                   web (Next.js) ── Supabase Auth ───┘
```

### Components
| Folder          | What it is                                                                 |
|-----------------|----------------------------------------------------------------------------|
| `orchestrator/` | HTTP + WebSocket server. OpenAI-compatible API, host registry, routing, failover, verification benchmarks, token ledger, service metrics and the OpenRouter provider feed. |
| `host-agent/`   | CLI run by hosts. Detects hardware, connects **outbound** over WebSocket (no open ports, NAT-safe), reports idle status, runs inference (and tool calling, never executing tools) against a local backend. `doctor` subcommand (`src/doctor.ts`): read-only pre-flight check with fixes per failure. |
| `web/`          | Next.js 16 + Tailwind 4 + Supabase Auth. Landing, Host dashboard, Buyer dashboard (both public guides when signed out). Reads/writes Supabase directly under RLS. The service-role key is used only by the Stripe webhook (`lib/supabase/admin.ts`). |
| `shared/`       | Wire protocol (zod), key/token generation + hashing (`@p2pai/shared/keys`, server-only), pricing (`@p2pai/shared/pricing`), published API limits (`@p2pai/shared/limits`: orchestrator defaults and the numbers the web quotes). One source of truth for every workspace. |
| `supabase/migrations/` | Postgres schema + RLS, numbered and idempotent (`001_init.sql`, `002_stripe_credits.sql`, `003_starter_credits.sql`, `004_credit_spending.sql`, `005_host_earnings.sql`, `006_trusted_hosts_and_batches.sql`, `007_key_spend_limits.sql`, `008_api_hardening.sql`, `009_referral_attribution.sql`, `010_signup_attribution.sql`), pasted into the Supabase SQL editor in order; the orchestrator never runs DDL. Tests apply every file. |

### Key decisions (and why)
1. **TypeScript everywhere (Node ≥ 22.13).** One language, one toolchain, shared protocol types.
   MLX is reached through `mlx_lm.server` (OpenAI-compatible HTTP), so the agent does not need Python.
   Runs via `tsx`; can be bundled into a single binary later (Node SEA / `bun build --compile`).
2. **Outbound WebSockets from hosts.** Home routers/NAT block inbound traffic; hosts dial out, the
   orchestrator never dials in. Same transport works for Windows/Linux GPU hosts later.
3. **One `Store` interface, two backends.** `SqliteStore` (`node:sqlite`, zero deps) for dev/tests;
   `PostgresStore` (`pg`, Supabase Session pooler) when `DATABASE_URL` is set (`db/index.ts`). Both must
   pass the same contract suite (`test/store.test.ts`); the Postgres run uses PGlite (real Postgres in
   WASM) with the actual migration applied, so no Supabase or Docker is needed for tests.
4. **Backends are plugins** (`host-agent/src/backends/*`): `ollama` (its `:cloud` / `-cloud` proxy tags run on ollama.com, so
   they are never advertised: `/api/tags` entries with that name, `remote_host`/`remote_model` or size 0 are dropped, the agent drops
   cloud-named ids from every backend, and a cloud tag in `--models` exits 2 at startup and fails `doctor`'s backend check: VRAMGrid
   sells local GPU capacity only; `doctor` benchmarks the smallest model with size > 0), `openai-compat`
   (mlx_lm.server, LM Studio, llama.cpp server, vLLM; `--backend vllm` = openai-compat on :8000), `mock` (tests/CI).
   Adding CUDA hosts = no protocol change. Each backend says per model whether it does tool calling (`ModelInfo.tools`,
   decision 21); `--tools auto|on|off` decides what the agent offers.
5. **Benchmarks look like normal jobs.** The agent cannot tell a verification probe from paid traffic,
   so it cannot special-case it.
6. **Physics-based anti-spoofing.** Decode speed is bounded by memory bandwidth:
   `max tok/s ≈ bandwidth_GBps / model_size_GB`. The orchestrator measures tok/s itself (wall-clock,
   server side) on every job and benchmark and compares it to the ceiling for the *claimed* hardware: the Apple chip,
   else the NVIDIA GPUs nvidia-smi reports (summed for multi-GPU; RTX 30/40/50, RTX A4000–A6000 and datacenter HBM by name,
   any other NVIDIA card `UNKNOWN_CUDA_BANDWIDTH` = 1800 GB/s), else no check (AMD, CPU-only). Table rule: real peak
   bandwidth ≤ table × `spoofTolerance` for every card a name covers (laptop parts, memory variants), so honest hosts can't trip it. A
   node faster than physically possible for its claimed hardware is quarantined, but only on a sample of
   ≥ 32 completion tokens over ≥ 500 ms of decode (shorter bursts are skewed by chunk coalescing; they still update
   tok/s). Gemma 4 E2B/E4B count as 2.5/3.5 GB of dense weights (their file is mostly Per-Layer Embedding tables,
   `denseWeightGB` in `nodes/hardware-profiles.ts`). Requests with tools are never throughput samples: Ollama holds a tool
   call (and text that might start one) back and sends it at once, so chunk timing says nothing about decode speed. A node
   that cannot echo a random nonce is not running a real model and fails verification.
7. **Orchestrator-verified usage.** Token counts reported by hosts are capped by what the
   orchestrator can independently bound (UTF-8 bytes delivered, prompt bytes). Hosts cannot inflate
   earnings beyond what they actually streamed. Both `reported_*` and `credited_*` are stored. With tools
   (`util/tokens.ts`): delivered tool calls count as name + arguments bytes + `TOOL_CALL_OVERHEAD_TOKENS` each; the prompt
   bound adds the tools' JSON, a fixed template allowance and the calls/results in the history.
8. **Failover = continuation.** If a host dies mid-stream, the orchestrator re-dispatches to another
   host with the already-delivered text as an assistant prefill, and keeps streaming to the client on
   the same response id. Each host is credited only for the tokens it produced. Not after a tool call has started:
   a half-written call can't be prefilled portably, so the request fails (502 `upstream_failed`, free) and the client retries.
9. **Ownership everywhere.** Every node belongs to the user whose join token enrolled it; every request
    to the owner of the API key. Secrets are 256-bit, shown once, stored as SHA-256 (`shared/src/keys.ts`).
    The web mints them server-side and inserts under the user's RLS session; the orchestrator only
    looks hashes up. Money is integer micro-cents (`shared/src/pricing.ts`): buyers pay the prompt once,
    every host is paid `HOST_PAYOUT_SHARE` of its own work.
10. **RLS is the web app's security boundary.** Table privileges are revoked from `anon`/`authenticated`
    and only safe columns are granted back (no secret hashes, no counterparty user ids). Aggregates use
    `security_invoker` views. Covered by `test/rls.test.ts` — extend it with every policy change.
11. **Self-healing by default.** Agents reconnect with exponential backoff + jitter; heartbeats and
   WS pings detect dead hosts in <35 s; repeated failures put a node in timed cooldown (auto-recovers);
   on boot the orchestrator marks stale state offline/aborted; benchmarks re-run on a schedule and
   when a node's model list changes. Close codes are shared (`WS_CLOSE` in `shared/src/protocol.ts`); `4000` means only
   "replaced by a newer connection with this node's identity". An agent replaced 3 times in a row (15 s backoff between,
   reset by any other close or a 10-min stable connection) logs that another copy is running and exits with code 3, so two
   terminals (or a terminal plus launchd/Task Scheduler) never fight; background launchers must not auto-restart on exit.
12. **Production = one bundled file behind a local tunnel.** `npm run build -w orchestrator` bundles the
    orchestrator + `@p2pai/shared` with esbuild into `orchestrator/dist/index.mjs` (npm deps external), run
    by systemd with plain `node` (`deploy/p2pai-orchestrator.service`). It binds `127.0.0.1`; cloudflared on the
    same VM is the only ingress, so forwarded headers are trusted from loopback only (`P2P_TRUST_PROXY`).
    Keepalive is two-sided (orchestrator and agent each ping every 20 s; Cloudflare cuts idle WS at ~100 s;
    the agent kills a socket silent for 50 s). SIGTERM drains in-flight completions, closes host sockets
    with 1012 (agents reconnect fast), then the DB pool. `/health` pings the DB and returns 503 with a
    generic reason (never driver errors). The app loads `.env` itself; systemd's EnvironmentFile is not used
    because it keeps inline comments in values.
13. **Orchestrator URL has one canonical form per audience** (`@p2pai/shared/urls`): buyers get `https://`
    (`toHttpUrl`), agents get `wss://` (`toWsUrl`). The web derives both from `NEXT_PUBLIC_ORCHESTRATOR_URL`;
    the agent accepts either. Dashboard snippets are pure functions in `web/lib/snippets.ts` (unit-tested); host setup
    commands avoid `&&`, continuations and comments so they paste into bash, zsh, PowerShell 5.1 and cmd. The collapsible
    "Keep it running in the background" commands (`hostBackgroundCommands`: nohup / launchd on macOS, minimized window / Task
    Scheduler on Windows) are per-shell, carry no join token (they reuse the saved identity) and never auto-restart.
    `/host` is public: signed out it is the setup guide + security FAQ (`web/app/host/host-info.tsx`, every claim checked
    against the agent's code: update it when the agent or protocol changes); signed in it is the host dashboard.
    `/privacy` (`web/app/privacy/page.tsx`, linked from the footer) is the privacy and data policy OpenRouter requires: every
    statement is checked against what the web app, orchestrator, agent and migrations collect and keep. Update it whenever that changes.
    Live network status (landing strip, `/host` pill, `components/grid-status.tsx`) comes from `/api/grid`, a CDN-cached (15 s)
    proxy of `/health` (`nodesOnline`, `nodesVerified`, `nodesAvailable`, `models`), re-validated in the browser (`web/lib/grid.ts`).
    Orchestrator down → "status unavailable" with no counts, never "0 nodes". Public `/api/*` proxies skip `proxy.ts` (no Set-Cookie); pages pass through it (session refresh, `?ref=` capture, decision 20).
    `/buyer` is public the same way: signed out it is the API overview for developers (`web/app/buyer/buyer-info.tsx`: quickstart,
    rate card, credit packs Stripe can sell, live models, FAQ with `FAQPage` + `Service` JSON-LD; every number from `@p2pai/shared` or
    `lib/credit-packs.ts`, every answer checked against the code and `/privacy`); signed in it is the API dashboard.

14. **Credits only go up through one function.** Stripe Checkout (`web/app/api/stripe/*`): the checkout route takes
    the user from the Supabase session and the Price from env (`STRIPE_PRICE_<pack>`: 5, 10, 25, 50, 100; a pack is offered only if its env var is set; the client sends only a pack id).
    The webhook verifies the signature over the raw body, credits only paid USD sessions whose `metadata.credits_cents`
    is a known pack and ≤ `amount_total` (`web/lib/stripe-credit.ts`), and calls `credit_user_from_stripe()` with the
    service role. That function is `security definer`, executable by `service_role` only, and idempotent on the
    Checkout Session id (`stripe_payments` PK), so webhook retries never double-credit. Balances are micro-cents in
    `credit_balances`. The only other credit is the one-time $1.00 starter grant (`STARTER_CREDIT_MICROCENTS`), written by
    `handle_new_user()` (`003_starter_credits.sql`, re-tagged by `004`) in the same transaction as the `auth.users` insert.
    In SQLite dev mode the dev user is seeded with $100 of bought credit (`app.ts`); that is the only other path.

15. **Credits go down once per request, only for an answer, and only bought credit becomes host payouts.** The dispatcher
    refuses a request (402 `insufficient_quota`) unless the buyer's balance is > 0. Attempts are priced as they end and
    `Dispatcher.settle()` debits their sum once, atomically, when the request ends (`Store.debitCredits`, starter credit
    first), then writes the ledger rows. Only `completed` and `client_closed` requests are charged: a `failed` request is
    free and pays no host, even after partial output. An attempt that produced no text (timeout before the first token,
    disconnect, "busy", refusal) costs 0, pays 0 and does not consume the prompt charge, so stalling earns nothing.
    `credit_balances.promo_microcents` is the starter part of the balance.
    `splitDebit` (`shared/src/pricing.ts`) says what paid for a debit (starter / bought / overdraft), and the host is paid
    only the bought share (`payableMicrocents`). Starter credit and overdraft are never paid out, so Sybil signups can't be
    cashed out through a host the same person owns. A buyer routed to a node they own pays 0 and the node earns 0.
    `Dispatcher.admit()` closes the concurrent-overdraft gap: each request reserves its worst-case cost in `SpendGuard`
    (dearest host for the model and route, prompt bounded by bytes, `max_tokens` or `P2P_RESERVE_COMPLETION_TOKENS`) until it
    ends; `available = balance − reserved` (and the key's limit − spent − reserved). If `available` can't pay for the default
    reserve, `max_tokens` is lowered to what it can (finish_reason "length"); below one token → 402. Also 429 above
    `P2P_MAX_CONCURRENT_PER_USER` running requests (batch exempt) and above `P2P_RATE_LIMIT_RPM` per key (token bucket shared by
    every POST: chat, file upload, batch create; `OpenAiApi.checkRate`). Buyers can cap each key (`api_keys.spend_limit_microcents`, `007`); `debitCredits` adds to
    `spent_microcents` in the same statement. Reservations are in memory (one orchestrator process).

16. **Revenue levers live in `shared/src/pricing.ts`, priced in one place (`modelPrice` → `routePrice` → `priceAttempt`).**
    - Per-model prices: `P2P_MODEL_PRICES` (USD per 1M, parsed in `config.ts`) wins, then the built-in `MODEL_PRICES`
      (`qwen3.5:9b` $0.04/$0.12, `gemma4:12b` $0.05/$0.15), then the size tier for that model id.
      `/v1/models` shows each model's price in OpenRouter's `pricing` format (USD per token strings, the most any host charges).
      The web never recomputes a model's price: public `/pricing` (rate card from `PRICE_TIERS`) and the `/buyer` model list parse
      those strings back to µ¢ (`web/lib/model-rates.ts`, `usdPerTokenStringToMicrocents`, `tierForPrice`; a price matching no tier
      is shown as "custom").
    - Premium route `<model>:trusted` (`parseModelRoute`): only nodes the operator flagged (`POST /admin/nodes/:id/trust`,
      `nodes.trusted`), at `TRUSTED_PRICE_MULTIPLIER` (2x) with `TRUSTED_HOST_SHARE` (70%) to the host.
    - Batch API (`api/batches.ts` + `inference/batch-runner.ts`): OpenAI-compatible `/v1/files` + `/v1/batches`, at
      `BATCH_PRICE_MULTIPLIER` (0.5x), idle nodes only (`RouteFilter.idleOnly`), never queued ahead of interactive traffic.
      One line at a time per batch, cursor stored with each result line (resumes after restart; at-least-once).
      Waiting for capacity writes nothing. Files are capped and purged after `P2P_BATCH_RETENTION_MS` for the free-tier DB.
    - Host earnings → API credit (`005_host_earnings.sql`, `convert_host_earnings()`): principal as bought credit, the
      `HOST_CREDIT_BONUS` (25%) as starter credit so it can never be paid out again. Cash payouts (not built) must subtract
      `host_credit_conversions` and respect `MIN_CASH_PAYOUT_MICROCENTS` ($25): Stripe Connect charges the platform
      $2 per monthly active account + 0.25% + 25c per payout when the platform handles pricing.

17. **Founding Host Beta is computed from the ledger, and only its count is public.** A slot belongs to each of the first
    `FOUNDING_HOST_SLOTS` (15, `shared/src/pricing.ts`) accounts, ordered by the first passed benchmark of any of their machines
    that is not quarantined now (`Store.listFoundingHosts`; no table, no migration). `GET /network/founding-hosts` returns only
    `{ slots, claimed }`, cached 60 s in the orchestrator (`api/founding.ts`, serves the last good value if the DB fails); the web
    proxies it at `/api/founding-slots` (CDN 30 s) for the live meter on `/host` (`app/host/founding-slots.tsx`). The 0% fee is
    settled by hand: `orchestrator/scripts/founding-host-payouts.ts` (read-only) reads `Store.hostPayoutTotals` (ledger payouts
    split standard / `:trusted` by the request's model id) and owes `payout × (1 − share) / share` per route, exact in integer µ¢
    (`scripts/founding-settlement.ts`). Payout code lives only in `scripts/` and the Store: `test/founding.test.ts` fails if web,
    shared or any served orchestrator module references it. Settlements are not recorded yet, so settle by `--since/--until`
    period, never the same period twice.

18. **Operator alerts are optional, fire-and-forget and rate-limited** (`orchestrator/src/alerts.ts`, `P2P_DISCORD_WEBHOOK_URL`).
    Unset = no timers, no queries. `send()` never throws or awaits the network (5 s fetch timeout, failures only logged), the
    same alert key is sent once per window (10 min; a node's "verified" once per 24 h), and the channel gets at most 10
    messages a minute. Triggers: the verifier emits `verified` on the registry when a node passes a benchmark while unverified
    (a known host reconnecting keeps its DB flag, so it is not announced); the founding count is re-read uncached after each
    such event and announced when it rises above the baseline read at boot (the count comes from `api/founding.ts`, still the
    only served reader of the founding list); "grid empty" needs `nodesAvailable` to go from > 0 to 0 and stay there 60 s
    (one busy host is not an outage), and "recovered" is sent only after an announced outage. Host-supplied text is shown in
    inline code with mentions disabled. Alerts stop before host sockets close on shutdown.

19. **What buyers see is written by us, and every response ends in a shape their client can parse.**
    - Buyer-facing messages (HTTP errors, the in-stream error event, `requests.error`, batch error lines) come only from
      `DispatchError` / `publicOutcome()` (`inference/attempt.ts`), never from host text: a host's `job_error` message can name
      its LAN addresses and local paths, or say anything a dishonest host wants. Raw host text goes to logs, node events and
      the operator-only `usage_ledger.error` (not granted to app users).
    - A non-retryable host error gets a second opinion: if another host is free, the request goes there; if that host serves
      it, the refusing host gets a failure strike; if it refuses too (or none is free), 400 `invalid_request` and no strikes,
      so a buyer can't cool honest hosts down with bad requests.
    - Every 429 and 503 carries `Retry-After` (`DispatchError.retryAfterSec` / `HttpError.extra`); errors carry `param`.
    - Non-streaming requests still running after `P2P_NONSTREAM_KEEPALIVE_MS` commit to 200 and send a newline every 15 s,
      so Cloudflare's 100 s first-byte limit never produces a 524 HTML page; an error after that is a 200 with an error body.
    - The response is written before the `requests` row is saved (`OpenAiApi.persist`, failures logged), and a database error
      inside the dispatcher still ends a started stream with an error event and `data: [DONE]`.
    - `/v1/models` and routing list only nodes that are verified (with `P2P_REQUIRE_VERIFIED`) and not quarantined;
      `created` is the model's first-seen time in this process, stable across calls.
    - `/v1/*` is CORS-open to every origin (bearer keys, no cookies); other routes follow `P2P_CORS_ORIGIN`.
    - Batch files: per-key rate limit on POSTs and `P2P_BATCH_MAX_STORAGE_BYTES` per account (uploads, batch creation, and
      the runner before each line), counted by `Store.batchStorageBytes`.
    - The public reference is `web/app/docs/page.tsx` (limits from `@p2pai/shared/limits`); update it with any API change.
      Its "Connect your tools" recipes (OpenCode, Cline / Roo Code, Continue, OpenAI SDKs) are pure functions in
      `web/lib/snippets.ts`; the coding-agent recipes use a model whose `supported_parameters` include `tools`, and the callout
      says agents need one: keep it true.

20. **Referral attribution is recorded, not paid** (`009_referral_attribution.sql`, `web/lib/referral.ts`). `proxy.ts` keeps a
    `?ref=<code>` from any page (`[A-Za-z0-9_-]{1,32}`, anything else dropped) in the HttpOnly `vramgrid_ref` cookie (30 days, last
    click wins) and, on the first signed-in request that carries it, sets `profiles.referred_by` under RLS if it is still null, then
    clears the cookie. A user's code is their id without hyphens (shown on `/host`). The column is set once for every role (trigger),
    `referred_at` is stamped by that trigger, and self-referral is a check violation. Post-beta rev-share must decide whether
    referrals attached long after `profiles.created_at` count.

21. **Tool calling is routed by capability, so the protocol stayed at version 1** (`shared/src/protocol.ts`, `inference/tool-calls.ts`).
    - Request: `tools` (function tools only, `MAX_TOOLS` = 128, `MAX_TOOLS_JSON_BYTES` = 512 KiB, OpenAI's name pattern, no
      duplicates), `tool_choice` (none / auto / required / named; required or named without tools is a 400), `parallel_tool_calls`,
      assistant `tool_calls` (arguments as a string, or an object we stringify) and `tool` messages (`tool_call_id` required; the
      function name is resolved from the history and sent as `name`). Legacy `functions` / `function_call` / role `function`: 400.
      `strict` is accepted, not enforced.
    - Routing: every agent-facing tool field is optional. A model offers tools only when its agent sends `ModelInfo.tools: true`
      (Ollama: `/api/show` capabilities include "tools"; openai-compat: only with `--tools on`; `--tools off`: none). A request that
      offers tools or has tool turns in its history (`needsToolSupport`) goes only to such nodes (`RouteFilter.tools`), so agents
      from before tool calling still get byte-identical plain jobs. No such node for the model → 400 `unsupported_feature`, param
      `tools`, before any money is checked. `/v1/models` lists `supported_parameters` (OpenRouter's field) with tools / tool_choice /
      parallel_tool_calls, and `p2p.tool_hosts`, while a host serves them.
    - Wire: `infer` carries `tools`, `toolChoice`, `parallelToolCalls`; `chunk` carries `toolCalls` deltas (`index`, `name` on a
      call's first delta, `arguments` pieces). Hosts send no call ids and keep finish reason stop/length: the orchestrator mints
      `call_<24 hex>` ids, checks the index order and names (`ToolCallAssembler`; a violation fails the attempt as a host error),
      drops calls after the first when `parallel_tool_calls` is false (Ollama can't be told), and reports `tool_calls` itself. The
      agent passes tool deltas on only for jobs that offered tools.
    - Backends: Ollama gets tool calls with object arguments and tool results with `tool_name`; tool_choice none sends no tools, a
      named one sends only that tool, required is best effort. openai-compat gets OpenAI's exact message shape plus the three fields.
    - Buyers: SSE `delta.tool_calls`, one call delta per chunk; non-streaming `message.tool_calls` with `content: null` when there
      is no text. Requests offering tools get `P2P_TOOL_CALL_TIMEOUT_MS` (180 s) as first-token and stall timeout at least, because
      Ollama sends a call only when it is complete.

22. **Service metrics mirror OpenRouter's scoring, in memory** (`orchestrator/src/metrics.ts`, `api/openrouter.ts`).
    - `OpenAiApi` records each interactive request it finishes (`ServiceMetrics.record`, after the response is written) under
      the model id buyers see (`:trusted` separate). Only models served when the request arrived, or already tracked, are
      recorded, so a typo'd id never starts a series and a 404 for a tracked model is a failure (hosts went missing).
      Rules (`classifyOutcome`): uptime = success / (success + failure); 5xx and 404 fail; other 4xx are buyer errors and 429 is
      counted apart (a busy grid is a 429, so it never lowers uptime). OpenRouter also counts 401/402 and every 5xx against a provider.
      Latency = arrival → first text or tool delta; throughput = completion tokens / whole request time; availability = share of
      minutes with a verified host (`startAvailabilitySampler`, 60 s, unref'd, stopped on shutdown). Batch lines are not measured.
    - One-minute buckets kept 24 h, log-scale histograms (bins 10% wide, percentiles within ~5%), at most
      `MAX_TRACKED_MODELS` (50): traffic evicts the least recently active model, availability samples never evict. Lost on restart.
    - `GET /network/metrics` (public, 15 s cache) shows rates only, null below `PUBLIC_MIN_REQUESTS` (20) per window: request
      volume stays private. `GET /admin/metrics` has the full snapshot with counts.
    - `GET /network/openrouter/models` is OpenRouter's provider feed (`schema_version` 2.4, `{ data: [...] }`). Its root rejects
      unknown keys, so it is a separate route, never `/v1/models`. Same price as `/v1/models`; `quantization` only when every host's
      label maps to the same OpenRouter value; tool parameters while a host serves tools (OpenRouter enables tools only after its
      own capability tests). Image, file and video inputs are declared with empty `sources`, because OpenRouter routes media to any
      endpoint that doesn't decline it, even one listing only text input (we refuse media with a 400). `sources` is not allowed on
      the text input, and OpenRouter ignores it on audio. `P2P_OPENROUTER_MODELS` picks the
      models offered and adds slug, Hugging Face id, name, context and output limits. Standard route only.

23. **AI search visibility (GEO) pages state only checked facts** (`web/lib/geo.ts`, `LAST_VERIFIED`). `/ai-info` (fact sheet for
    assistants), `/compare/*` (three comparison pages, each with a `FAQPage` JSON-LD built from the same strings it shows) and
    `/llms.txt` (route handler, live model list with a fallback) take prices and limits from `@p2pai/shared`, and tool-calling
    availability from the live catalog. Competitor claims stay general; re-check every claim and bump `LAST_VERIFIED` when the
    product changes (`/compare/*` carry their own `COMPARE_VERIFIED`, so a fact refresh never re-dates them). Hardware-fit host pages
    (`HARDWARE_PAGES`, e.g. `/host/rtx-3070-8gb`) state measured numbers from one dated run plus a dated `/v1/models` capture; rates
    come from `@p2pai/shared`. The Founding Host end date (`FOUNDING_HOST_BETA_END`) is copy only, settled by hand. `app/robots.ts` names the AI crawlers explicitly (search, assistant and training crawlers); `app/sitemap.ts` lists `PUBLIC_PATHS`
    with `PAGE_UPDATED` as lastmod (bump a page's date when its text changes, never per build); `next.config.ts` 308-redirects
    www.vramgrid.com to the apex, query kept so `?ref=` survives; the proxy skips
    robots.txt / sitemap.xml / llms.txt. The global footer links all of them.
    Signup asks an optional "How did you hear about VRAMGrid?" (`components/hear-about-fields.tsx`, `lib/attribution.ts`); answers
    ride in the signup's user metadata and an `auth.users` trigger copies them to `signup_attribution` (`010`, operator-only, never
    blocks a signup; the SQL lists must match `lib/attribution.ts`, tested in `rls.test.ts`).

### Request lifecycle
1. Buyer sends `POST /v1/chat/completions` with `Authorization: Bearer <api key>` (stored as SHA-256). A `:trusted`
   suffix restricts routing to vetted nodes. An untagged model nobody serves resolves to `<model>:latest` if a host on that route
   serves it (`nodes/model-alias.ts`, in `OpenAiApi.resolveRoute`; exact match wins, tagged names never change); routing, queueing,
   the `infer` frame, pricing, the `requests` row and the response all use the resolved id. Model no verified host serves → 404;
   balance ≤ 0 → 402 `insufficient_quota`.
2. Router picks a node: online, authenticated, verified, idle, not in cooldown/quarantine, has the
   model (and offers tools for it, if the request has tools or tool turns), has a free slot → least active jobs, then highest
   measured tok/s. If all are busy, a new request gets 429 `no_capacity` (type `requests`, `Retry-After`) at once:
   `P2P_QUEUE_TIMEOUT_MS` defaults to 0 because OpenRouter counts every 5xx against uptime and asks providers for an early 429
   instead of queueing (it then tries another provider). A failover attempt waits up to `P2P_FAILOVER_WAIT_MS` (15 s) for another
   host, since the buyer already has part of the answer, then 503 `upstream_failed`. Batch work never waits.
   A free slot wakes every waiting request and is not reserved: the dispatcher re-checks it (`Registry.canTake`) with no `await`
   before the job starts, and a request that lost it waits again for the rest of its time, with the host still eligible.
3. `infer` frame goes to the node; `chunk` frames (text, tool-call deltas) stream back and are forwarded as SSE.
4. First-token timeout (cold model load) and inter-token stall timeout guard every attempt.
5. On disconnect/error/stall: cancel, exclude that node, retry on another with continuation
   (max `P2P_MAX_ATTEMPTS`), unless a tool call had started (decision 8); a non-retryable error gets a second opinion
   (decision 19). Client disconnect → `cancel` to the node.
6. When the request ends, the attempts' total is debited once if it completed or the client disconnected (0 if it failed,
   0 for attempts that produced nothing, 0 if the node is their own), and each host's payout is limited to the
   bought-credit share. `usage_ledger` row per attempt (status, credited tokens, cost, payout, buyer + host user ids), plus a
   node-less row if the request never reached a node; `requests` row updated with buyer-facing totals after the response is sent.

### Wire protocol (`shared/src/protocol.ts`)
Agent → orchestrator: `hello`, `status` (heartbeat, every 10 s), `chunk`, `done`, `job_error`.
Orchestrator → agent: `welcome` (issues node id + secret on first enrollment), `rejected`,
`infer`, `cancel`. All frames are JSON validated with zod on receipt; invalid frames are dropped
and logged. Bump `PROTOCOL_VERSION` on breaking changes. Additive fields stay optional and are gated by a capability the
agent advertises (tool calling: `ModelInfo.tools`, decision 21) so mixed agent versions keep working without a bump.

### Identity
A host generates a **join token** on the Host Dashboard (per user, 30-day expiry, revocable). On first
connect the agent sends it; the orchestrator looks up its hash, creates a node owned by that user, and
issues `nodeId` + `nodeSecret` (only the hash is stored). The agent persists them in
`~/.p2pai/identity.json` and uses them on every reconnect, so revoking/expiring a join token blocks new
enrollments but never disconnects existing machines. In SQLite mode, `P2P_JOIN_TOKEN` / `P2P_DEV_API_KEY`
from `.env` are seeded as secrets of the user `local-dev`.

---

## 2. Zero-cost stack rules (hard constraints)

- **$0/month.** Only free tiers or software we run ourselves. No paid SaaS, no paid add-ons.
  - Web: Vercel Hobby (Next.js). Auth + Postgres: Supabase free. Payouts: Stripe Connect (no fixed fee).
  - Orchestrator host (needs long-lived WebSockets, so **not** Vercel serverless): Oracle Cloud
    Always Free ARM VM, fronted by a free Cloudflare Tunnel for TLS. Fallback: any always-on
    machine + Cloudflare Tunnel.
- Never add a dependency that needs a paid account, a credit card at runtime, or native compilation
  unless there is no alternative. Prefer Node built-ins (`node:sqlite`, `node:http`, `node:test`,
  `node:util` parseArgs, `process.loadEnvFile`).
- Design for free-tier limits: Supabase 500 MB DB → ledger rows must stay small (aggregate daily
  in Phase 2); Vercel → no long-running functions, the dashboard reads aggregates only.
- No secrets in git. Config comes from env (`.env`, generated by `npm run setup`).

## 3. Coding standards

- TypeScript `strict`. No `any` unless at a validated boundary. ESM only.
- Validate **every** external input with zod: HTTP bodies, WS frames, backend responses where cheap.
- OpenAI compatibility is a contract: response shapes, SSE framing (`data: …\n\n`, `data: [DONE]`),
  error shape `{ error: { message, type, code } }`, status codes (400/401/402/404/429/503). Don't invent
  fields in required places; extra fields only where clients ignore them.
- Business logic never touches SQL directly — only through `Store`.
- No silent failures: every caught error is either handled with a reason or logged with context
  (`log.warn/error` with `nodeId` / `requestId`).
- Timers and sockets must be cleaned up (no leaks on disconnect paths). Every in-flight job must
  resolve exactly once.
- Small modules, named exports, no classes where a function will do (sessions/stores are fine as
  classes). Comments explain *why*, not *what*.
- Tests: `node:test` via `tsx --test` (`orchestrator/test`, `host-agent/test`). The e2e test (`orchestrator/test/e2e.test.ts`) spins up a real
  orchestrator and mock agents and must keep passing (streaming, usage, ledger, failover, auth, `doctor` enrolls nothing, failed requests are free,
  host error text never reaches buyers, tool calls streamed and not, tool routing, no failover mid tool call). Mock triggers
  (`--mock-stall-trigger`, `--mock-error-trigger`, `--mock-reject-trigger`) simulate bad hosts, `--mock-tool-trigger` makes the mock
  call the offered tools and `--mock-model` changes its model id; `test/openai-api.test.ts` and `test/tools.test.ts` cover the HTTP
  layer with a stub dispatcher; `test/queue.test.ts` covers waiting for a busy host (real dispatcher and registry, fake socket).
- `doctor` must stay read-only: no `hello` frame, no identity writes, only `127.0.0.1` port probes. Its output is ASCII with
  each command on its own line (pastes into bash, zsh, PowerShell 5.1, cmd); keep `/host` step 3 and its FAQ entry in sync.
- Run `npm run typecheck && npm test` before considering a change done.
- TypeScript is pinned to 5.9.x: TS 7 (native) is out, but Next.js still needs the TS 5 JS API.

## 4. Configuration (env)

| Var | Default | Purpose |
|---|---|---|
| `P2P_PORT` / `P2P_HOST` | `8787` / `0.0.0.0` | Orchestrator listen address (8787 avoids clashing with `mlx_lm.server` on 8080) |
| `DATABASE_URL` | — | Set → Supabase Postgres (Session pooler URI). Unset → SQLite |
| `DATABASE_SSL` / `DATABASE_CA_CERT` | `require` / — | `require` (encrypted), `verify` (+ CA file), `disable` (local PG) |
| `P2P_DB_PATH` | `orchestrator/data/p2pai.sqlite` | SQLite file |
| `P2P_DEV_API_KEY` | — | Dev buyer key seeded on boot (owner: `P2P_DEV_USER_ID`) |
| `P2P_JOIN_TOKEN` / `P2P_DEV_JOIN_TOKEN` | — | Dev join token seeded on boot; the agent also reads `P2P_JOIN_TOKEN` |
| `P2P_DEV_USER_ID` | `local-dev` (SQLite only) | Owner of seeded dev secrets; on Postgres must be a real auth user id, else nothing is seeded |
| `P2P_ADMIN_TOKEN` | — | Protects `/admin/*` |
| `P2P_CORS_ORIGIN` | `*` | Comma-separated browser origins allowed by CORS on non-API routes (`/health`, `/network/*`, `/admin/*`; set to the Vercel URL in prod). `/v1/*` always allows every origin |
| `P2P_TRUST_PROXY` | `loopback` | Honour `X-Forwarded-*` / `CF-Connecting-IP`: `loopback` (only from 127.0.0.1/::1), `true`, `false` |
| `P2P_WS_PING_INTERVAL_MS` | `20000` | Orchestrator → host WS ping (must stay well under Cloudflare's ~100 s idle cutoff) |
| `P2P_SHUTDOWN_GRACE_MS` | `8000` | SIGTERM: how long in-flight completions may finish |
| `P2P_HEALTH_DB_TIMEOUT_MS` | `2000` | `/health` → 503 if the DB ping is slower |
| `P2P_REQUIRE_VERIFIED` | `true` | Only route to nodes that passed a benchmark |
| `P2P_MAX_ATTEMPTS` | `3` | Attempts per request (failover) |
| `P2P_FIRST_TOKEN_TIMEOUT_MS` | `120000` | Allows cold model load |
| `P2P_STALL_TIMEOUT_MS` | `30000` | Max gap between tokens |
| `P2P_QUEUE_TIMEOUT_MS` | `0` | How long a new request waits for a free node before 429 `no_capacity` (0 = at once, OpenRouter's rule); default in `shared/src/limits.ts`, quoted on `/docs` |
| `P2P_FAILOVER_WAIT_MS` | `15000` | How long a failover attempt waits for another free node before 503 `upstream_failed` |
| `P2P_TOOL_CALL_TIMEOUT_MS` | `180000` | Requests offering tools: first-token and stall timeouts are at least this (Ollama sends a tool call only once complete) |
| `P2P_NONSTREAM_KEEPALIVE_MS` | `60000` | Non-streaming request still running after this: send 200 + a newline every 15 s (beats Cloudflare's 100 s first-byte limit) |
| `P2P_REBENCH_INTERVAL_MS` | `21600000` | Re-verify every 6 h |
| `P2P_ORCHESTRATOR_URL` | `ws://localhost:8787` | Agent: where to connect |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | — | `web/.env.local`; anon key also accepted as `NEXT_PUBLIC_SUPABASE_ANON_KEY` |
| `NEXT_PUBLIC_ORCHESTRATOR_URL` | `http://localhost:8787` | `web/.env.local`; shown in curl and host setup commands |
| `NEXT_PUBLIC_SITE_URL` | `https://vramgrid.com` | `web/.env.local`; `metadataBase`: absolute URLs for the Open Graph / Twitter cards (`app/**/opengraph-image.tsx`, `lib/og-card.tsx`) and icons |
| `NEXT_PUBLIC_HOST_CONTACT_URL` | — | `https://` (Discord invite, booking link) or `mailto:`; the "hands-on setup help" button on `/host`. Unset = no button |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | — | Web (server-only): create Checkout Sessions / verify webhook signatures |
| `STRIPE_PRICE_5` / `_10` / `_25` / `_50` / `_100` | — | Web (server-only): Stripe Price ids for the one-time credit packs; unset = pack not offered |
| `P2P_RATE_LIMIT_RPM` | `120` | Requests per minute per API key across every POST (0 = off); 429 with `Retry-After` |
| `P2P_MAX_CONCURRENT_PER_USER` | `8` | Interactive requests one account may run at once (0 = off); batch work is exempt |
| `P2P_RESERVE_COMPLETION_TOKENS` | `4096` | Completion tokens reserved for a request without `max_tokens` |
| `P2P_MODEL_PRICES` | — | JSON, model id → `{"prompt": usd, "completion": usd}` per 1M tokens (multiples of $0.01); overrides size tiers |
| `P2P_BATCH_MAX_FILE_BYTES` / `P2P_BATCH_MAX_REQUESTS` | `5242880` / `10000` | Batch API input limits |
| `P2P_BATCH_CONCURRENCY` | `2` | Batches worked on at once (one line at a time each) |
| `P2P_BATCH_RETENTION_MS` | `604800000` | Batches and batch files are deleted after 7 days (free-tier DB size) |
| `P2P_BATCH_MAX_STORAGE_BYTES` | `26214400` | Batch files (inputs + results) one account may keep stored (25 MB); 400 `storage_limit_exceeded` above it |
| `P2P_OPENROUTER_MODELS` | — | JSON, model id → `{slug?, huggingFaceId?, name?, contextLength?, maxOutputTokens?, quantization?}`: the models listed in the OpenRouter feed (`/network/openrouter/models`) and their OpenRouter ids. Unset = every served model |
| `P2P_DISCORD_WEBHOOK_URL` | — | Operator alerts to Discord (`orchestrator/src/alerts.ts`): host verified, founding slot claimed, grid empty / recovered. Unset = off. Secret |
| `SUPABASE_SERVICE_ROLE_KEY` | — | Web (server-only): used only by the Stripe webhook to call `credit_user_from_stripe()` |

## 5. Roadmap

### Phase 1 — Local end-to-end prototype ✅
- Monorepo, shared protocol, orchestrator, host agent, web placeholders.
- `/v1/models`, `/v1/chat/completions` (stream + non-stream, usage), API-key auth.
- WS host registry, heartbeats, reconnect, idle/battery gating, hardware detection.
- Nonce + throughput verification benchmark, bandwidth-ceiling spoof detection, quarantine, cooldown.
- Mid-stream failover with continuation; per-node ledger in SQLite; admin endpoints.
- e2e test with mock agents including a host crash mid-stream.

### Phase 2 — Auth, ledger & web dashboard ✅
- `PostgresStore` (auto-selected by `DATABASE_URL`) + `supabase/migrations/001_init.sql` with RLS.
- Supabase Auth (email + password); per-user join tokens replace the global token; user-owned API keys.
- `usage_ledger` with cost/payout micro-cents for every attempt (and node-less failures); size-tier pricing.
- Web: landing, Host dashboard (join token + setup command, live nodes, tokens, earnings),
  Buyer dashboard (keys create/revoke, network models, recent requests + spend, curl/SDK playground).
- Tests: store contract on SQLite + Postgres (PGlite), RLS policies, key hashing, pricing.

Deferred from Phase 2 (pick up first in Phase 3): ~~per-key rate limits & spend caps~~, ~~prepaid credit
balance enforcement~~ (both done in Phase 3), daily ledger roll-ups (free-tier DB size), canonical model catalog + aliasing
(`llama3.2:3b` ≙ `mlx-community/Llama-3.2-3B-Instruct-4bit`), node rename/remove from the dashboard.

### Phase 3 — Production deploy & automated Stripe payouts
- ✅ Deploy prep: orchestrator bundle + systemd unit + `deploy/ORACLE_CLOUD.md` (Oracle Always Free ARM VM,
  Cloudflare quick/named tunnel), two-sided WS keepalive, CORS allow-list, trusted proxy headers, graceful
  SIGTERM drain, DB-aware `/health`; web Vercel-ready (Root Directory `web`, `web/vercel.json`), `https→wss`
  in the host setup command, Windows `cmd` curl snippet.
- Next: actually deploy (VM + tunnel + Vercel), then the items below. Deferred Phase 2 items come first.
- ✅ Stripe Checkout prepaid credit packs ($5 / $10): `002_stripe_credits.sql`, checkout + webhook routes, Buyer Dashboard
  balance and Buy Credits panel.
- ✅ Orchestrator spends credit: 402 at zero, per-attempt debit, starter credit and self-routed work never paid out
  (`004_credit_spending.sql`).
- ✅ Limits: worst-case cost reservations (no concurrent overdraft), `max_tokens` lowered to the balance, per-account
  concurrency and per-key RPM limits (429), per-key spend limits set on the API dashboard (`007_key_spend_limits.sql`).
- ✅ Revenue: $25/$50/$100 packs ($25 featured), host earnings → credit with 25% bonus (`005`), per-model price overrides
  and OpenRouter-style pricing in `/v1/models`, `:trusted` premium route, half-price Batch API (`006`).
  Next: auto top-up (saved card, off-session charge), host vetting flow behind `trust`, batch progress on the dashboard.
- ✅ API hardening before external traffic (`008_api_hardening.sql`, decision 19): failed requests free, buyer-safe errors,
  Retry-After, non-streaming keepalive, verified-only catalog, open CORS on `/v1/*`, batch storage cap, `/docs` page,
  un-revokable keys, 30-day usage view.
- ✅ Growth prep: NVIDIA / CUDA decode ceilings (decision 6), `?ref=` referral attribution (`009`, decision 20, nothing paid yet),
  "Connect your tools" recipes on `/docs`.
- ✅ Tool calling (decision 21): `tools` / `tool_choice` / `parallel_tool_calls`, tool turns, routing to hosts that offer it,
  Ollama + openai-compat passthrough, `--tools`, `supported_parameters` in `/v1/models`. Next: referral settlement; tool-call
  quality checks in verification (a host could advertise tools for a model that calls them badly).
- Web on Vercel Hobby. Stripe Connect Express onboarding for hosts;
  scheduled payout job from the ledger (`MIN_CASH_PAYOUT_MICROCENTS`, holdback for fraud window, minus credit conversions).
  Consider letting Stripe handle pricing for connected accounts (no platform Connect fees) instead of the $2/active-account plan.
- Signed agent releases (single binary, macOS launchd plist for auto-start), auto-update channel.
- OpenRouter provider listing: ✅ metrics (`/network/metrics`, `/admin/metrics`) and provider feed (`/network/openrouter/models`),
  decision 22; ✅ a busy grid is an immediate 429 `no_capacity` (request lifecycle step 2). Next: publish a privacy/data
  policy, set up monthly invoicing to OpenRouter, then apply.

### Phase 4 — Autonomous ops & marketing scripts
- Synthetic canary requests per model every N minutes; auto-alerts (free: Discord/Telegram webhook).
- Fraud scoring from verification history; automated quarantine appeals via re-benchmark.
- Auto-scaling hints (which models are under-supplied → host notifications).
- Content/marketing scripts: host recruitment posts, model availability changelog, SEO pages generated
  from live catalog. Windows/Linux GPU support (CUDA via Ollama/llama.cpp) promoted to first-class.

## 6. Commands

```bash
npm install          # all workspaces
npm run setup        # writes .env with random secrets (idempotent)
npm run orchestrator # http://localhost:8787
npm run agent -- --backend ollama   # or mlx / vllm (openai-compat), or mock; --tools auto|on|off
npm run agent -- doctor --orchestrator wss://<host> [--json]   # read-only pre-flight check, exit 1 on failure
npm run web          # http://localhost:3000
npm run typecheck && npm test
npm run build        # all workspaces
npm run build -w orchestrator && npm run start:prod -w orchestrator   # production bundle (what systemd runs)
npm run key:create -w orchestrator -- <userId> [label]     # mint a buyer key (headless)
npm run token:create -w orchestrator -- <userId> [label]   # mint a join token (headless)
npm run founding:payouts -w orchestrator -- [--since <date>] [--until <date>] [--json]   # founding-host 0% fee settlement (read-only)
```
