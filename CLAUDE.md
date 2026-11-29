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
                    │  ─ ledger        │──► Store interface ─► SQLite (Phase 1)
                    └──────────────────┘                    └► Supabase Postgres (Phase 2+)
```

### Components
| Folder          | What it is                                                                 |
|-----------------|----------------------------------------------------------------------------|
| `orchestrator/` | HTTP + WebSocket server. OpenAI-compatible API, host registry, routing, failover, verification benchmarks, token ledger. |
| `host-agent/`   | CLI run by hosts. Detects hardware, connects **outbound** over WebSocket (no open ports, NAT-safe), reports idle status, runs inference against a local backend. |
| `web/`          | Next.js + Tailwind dashboards (placeholders in Phase 1).                   |
| `shared/`       | Wire protocol (zod schemas + TS types) shared by orchestrator and agent. One source of truth so the two sides cannot drift. |

### Key decisions (and why)
1. **TypeScript everywhere (Node ≥ 22.13).** One language, one toolchain, shared protocol types.
   MLX is reached through `mlx_lm.server` (OpenAI-compatible HTTP), so the agent does not need Python.
   Runs via `tsx`; can be bundled into a single binary later (Node SEA / `bun build --compile`).
2. **Outbound WebSockets from hosts.** Home routers/NAT block inbound traffic; hosts dial out, the
   orchestrator never dials in. Same transport works for Windows/Linux GPU hosts later.
3. **`node:sqlite` (built into Node) for Phase 1.** Zero native deps, zero cost. All DB access goes
   through the async `Store` interface (`orchestrator/src/db/store.ts`) so a `SupabaseStore` can be
   dropped in without touching business logic.
4. **Backends are plugins** (`host-agent/src/backends/*`): `ollama`, `openai-compat`
   (mlx_lm.server, LM Studio, llama.cpp server, vLLM), `mock` (tests/CI). Adding CUDA hosts = no
   protocol change.
5. **Benchmarks look like normal jobs.** The agent cannot tell a verification probe from paid traffic,
   so it cannot special-case it.
6. **Physics-based anti-spoofing.** Decode speed is bounded by memory bandwidth:
   `max tok/s ≈ bandwidth_GBps / model_size_GB`. The orchestrator measures tok/s itself (wall-clock,
   server side) on every job and benchmark and compares it to the ceiling for the *claimed* chip. A
   node faster than physically possible for its claimed hardware is quarantined. A node that cannot
   echo a random nonce is not running a real model and fails verification.
7. **Orchestrator-verified usage.** Token counts reported by hosts are capped by what the
   orchestrator can independently bound (UTF-8 bytes delivered, prompt bytes). Hosts cannot inflate
   earnings beyond what they actually streamed. Both `reported_*` and `credited_*` are stored.
8. **Failover = continuation.** If a host dies mid-stream, the orchestrator re-dispatches to another
   host with the already-delivered text as an assistant prefill, and keeps streaming to the client on
   the same response id. Each host is credited only for the tokens it produced.
9. **Self-healing by default.** Agents reconnect with exponential backoff + jitter; heartbeats and
   WS pings detect dead hosts in <35 s; repeated failures put a node in timed cooldown (auto-recovers);
   on boot the orchestrator marks stale state offline/aborted; benchmarks re-run on a schedule and
   when a node's model list changes.

### Request lifecycle
1. Buyer sends `POST /v1/chat/completions` with `Authorization: Bearer <api key>` (stored as SHA-256).
2. Router picks a node: online, authenticated, verified, idle, not in cooldown/quarantine, has the
   model, has a free slot → least active jobs, then highest measured tok/s. If all are busy, waits up
   to `P2P_QUEUE_TIMEOUT_MS`.
3. `infer` frame goes to the node; `chunk` frames stream back and are forwarded as SSE.
4. First-token timeout (cold model load) and inter-token stall timeout guard every attempt.
5. On disconnect/error/stall: cancel, exclude that node, retry on another with continuation
   (max `P2P_MAX_ATTEMPTS`). Client disconnect → `cancel` to the node.
6. Ledger entry per attempt per node; request row updated with final buyer-facing usage.

### Wire protocol (`shared/src/protocol.ts`)
Agent → orchestrator: `hello`, `status` (heartbeat, every 10 s), `chunk`, `done`, `job_error`.
Orchestrator → agent: `welcome` (issues node id + secret on first enrollment), `rejected`,
`infer`, `cancel`. All frames are JSON validated with zod on receipt; invalid frames are dropped
and logged. Bump `PROTOCOL_VERSION` on breaking changes.

### Identity
First connect uses the shared `P2P_JOIN_TOKEN`; the orchestrator issues `nodeId` + `nodeSecret`
(only the hash is stored). The agent persists them in `~/.p2pai/identity.json` and uses them on
every reconnect. Phase 2 replaces the join token with per-user enrollment tied to Supabase Auth.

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
  error shape `{ error: { message, type, code } }`, status codes (400/401/404/429/503). Don't invent
  fields in required places; extra fields only where clients ignore them.
- Business logic never touches SQL directly — only through `Store`.
- No silent failures: every caught error is either handled with a reason or logged with context
  (`log.warn/error` with `nodeId` / `requestId`).
- Timers and sockets must be cleaned up (no leaks on disconnect paths). Every in-flight job must
  resolve exactly once.
- Small modules, named exports, no classes where a function will do (sessions/stores are fine as
  classes). Comments explain *why*, not *what*.
- Tests: `node:test` via `tsx --test`. The e2e test (`orchestrator/test/e2e.test.ts`) spins up a real
  orchestrator and mock agents and must keep passing (streaming, usage, ledger, failover, auth).
- Run `npm run typecheck && npm test` before considering a change done.
- TypeScript is pinned to 5.9.x: TS 7 (native) is out, but Next.js still needs the TS 5 JS API.

## 4. Configuration (env)

| Var | Default | Purpose |
|---|---|---|
| `P2P_PORT` / `P2P_HOST` | `8787` / `0.0.0.0` | Orchestrator listen address (8787 avoids clashing with `mlx_lm.server` on 8080) |
| `P2P_DB_PATH` | `orchestrator/data/p2pai.sqlite` | SQLite file |
| `P2P_DEV_API_KEY` | — | Seeded as a buyer key on boot (dev convenience) |
| `P2P_JOIN_TOKEN` | — | Required for new host enrollment |
| `P2P_ADMIN_TOKEN` | — | Protects `/admin/*` |
| `P2P_REQUIRE_VERIFIED` | `true` | Only route to nodes that passed a benchmark |
| `P2P_MAX_ATTEMPTS` | `3` | Attempts per request (failover) |
| `P2P_FIRST_TOKEN_TIMEOUT_MS` | `120000` | Allows cold model load |
| `P2P_STALL_TIMEOUT_MS` | `30000` | Max gap between tokens |
| `P2P_QUEUE_TIMEOUT_MS` | `30000` | Wait for a free node before 503 |
| `P2P_REBENCH_INTERVAL_MS` | `21600000` | Re-verify every 6 h |
| `P2P_ORCHESTRATOR_URL` | `ws://localhost:8787` | Agent: where to connect |

## 5. Roadmap

### Phase 1 — Local end-to-end prototype ✅ (this commit)
- Monorepo, shared protocol, orchestrator, host agent, web placeholders.
- `/v1/models`, `/v1/chat/completions` (stream + non-stream, usage), API-key auth.
- WS host registry, heartbeats, reconnect, idle/battery gating, hardware detection.
- Nonce + throughput verification benchmark, bandwidth-ceiling spoof detection, quarantine, cooldown.
- Mid-stream failover with continuation; per-node ledger in SQLite; admin endpoints.
- e2e test with mock agents including a host crash mid-stream.

### Phase 2 — Auth, ledger & web dashboard
- `SupabaseStore` implementing `Store`; SQL migrations in `orchestrator/migrations/`.
- Supabase Auth for hosts and buyers; per-user host enrollment replaces `P2P_JOIN_TOKEN`.
- Buyer API key management (create/revoke, per-key rate limits & spend caps) in `/web/buyer`.
- Host earnings dashboard (`/web/host`): tokens/day per node, uptime, verification state.
- Pricing table per model family (price per 1M prompt/completion tokens), credits/prepaid balance.
- Daily ledger roll-ups to stay inside free-tier DB size. Canonical model catalog + aliasing
  (`llama3.2:3b` ≙ `mlx-community/Llama-3.2-3B-Instruct-4bit`).

### Phase 3 — Production deploy & automated Stripe payouts
- Orchestrator on Oracle Always Free VM + Cloudflare Tunnel (`wss://`), systemd/pm2 supervision.
- Web on Vercel Hobby. Stripe Checkout for buyer credits; Stripe Connect Express onboarding for hosts;
  scheduled payout job from the ledger (min payout threshold, holdback for fraud window).
- Signed agent releases (single binary, macOS launchd plist for auto-start), auto-update channel.
- OpenRouter provider listing: uptime, latency and throughput metrics endpoint.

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
npm run agent -- --backend ollama   # or mlx (openai-compat), or mock
npm run web          # http://localhost:3000
npm run typecheck && npm test
```
