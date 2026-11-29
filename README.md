# p2pAI

Peer-to-peer LLM inference marketplace. Idle Apple Silicon Macs run open-weight models locally
(Ollama or MLX) and sell them through one **OpenAI-compatible API** (`/v1/chat/completions` with
streaming + usage, `/v1/models`). Architecture, rules and roadmap: see [CLAUDE.md](CLAUDE.md).

```
orchestrator/   OpenAI API + host registry + routing + failover + verification + SQLite ledger
host-agent/     CLI for hosts: hardware detect, idle gating, outbound WebSocket, local inference
web/            Next.js + Tailwind dashboards (Phase 1 placeholders)
shared/         Wire protocol (zod schemas) used by orchestrator and agent
```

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
before verification finishes wait up to 30 s for the node.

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
```

The SQLite file is at `orchestrator/data/p2pai.sqlite`. You can open it with `sqlite3`, or any SQLite viewer.

### 7. (Optional) Dashboard

```bash
npm run web          # http://localhost:3000 — shows live hosts/models from the orchestrator
```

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
npm run agent -- --models llama3.2:3b    # serve only specific models
npm run agent -- --max-concurrency 2     # parallel jobs (if RAM allows)
npm run agent -- --allow-battery         # MacBooks pause on battery by default
```

## Tests

```bash
npm run typecheck
npm test     # unit tests, plus e2e with a real orchestrator and mock agents (streaming, usage, ledger, auth, mid-stream crash failover)
```

## What's implemented in Phase 1

| Area | Behaviour |
|---|---|
| API | `/v1/models` and `/v1/chat/completions` (stream and non-stream). OpenAI error envelope. `stream_options.include_usage`. Usage is also attached to the final chunk. SSE keepalives during cold model loads. CORS. |
| Auth | Buyer API keys stored as SHA-256 hashes. Hosts enroll with a join token, then authenticate with their node ID and secret. |
| Routing | Picks the node with the fewest active jobs, then the highest measured tok/s. Waits for capacity up to `P2P_QUEUE_TIMEOUT_MS`. |
| Failover | First-token and stall timeouts. If a node disconnects or errors, the request moves to another node and continues from the text already delivered (up to 3 attempts). If the client disconnects, the job is cancelled on the node. |
| Health | WebSocket pings, 10 s heartbeats, 35 s dead-node detection. Repeated failures put a node in cooldown, which ends automatically. Agents reconnect with backoff and jitter. On boot, the orchestrator cleans up state left by the previous run. |
| Verification | Nonce-echo benchmark. tok/s is measured by the orchestrator, not reported by the host. Bandwidth-ceiling spoof detection, which quarantines the node. Re-verification every 6 h and whenever the node's model list changes. |
| Ledger | One entry per node per attempt. The usage counts that hosts report are capped by what the orchestrator can bound, and both the reported and credited counts are stored. |
| Host agent | Detects chip, RAM and GPU. Reads macOS idle time and battery state, and Windows idle time. Backends: Ollama, any OpenAI-compatible server (MLX, LM Studio, llama.cpp) and mock. Graceful drain on Ctrl+C. |

Not yet supported, and rejected with a clear 400 error: tool calling, image inputs, `n > 1` and JSON mode.
These are tracked in the CLAUDE.md roadmap.

## Troubleshooting

- **`503 no_capacity`**: the node isn't verified yet, is busy, or is paused (user active or on battery).
  Check `GET /admin/nodes` and look at `live.availability.reason`.
- **`404 model_not_found`**: the model ID must match exactly what `GET /v1/models` lists.
- **Agent logs `backend unreachable`**: start Ollama or `mlx_lm.server`. The agent picks it up within 60 s, without a restart.
- **`invalid node credentials`** after wiping the DB: delete `~/.p2pai/identity.json`, or keep the join
  token configured so the agent re-enrolls automatically.
