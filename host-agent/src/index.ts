#!/usr/bin/env -S npx tsx
// p2pai host agent CLI.
//   npm run agent -- --backend ollama
//   npm run agent -- --backend mlx --backend-url http://127.0.0.1:8080
//   npm run agent -- detect
//   npm run agent -- doctor --orchestrator wss://... [--json]
import { existsSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HostAgent, AGENT_VERSION } from "./agent";
import { MockBackend } from "./backends/mock";
import { OllamaBackend, cloudModelIds, cloudModelsRejected } from "./backends/ollama";
import { OpenAiCompatBackend } from "./backends/openai-compat";
import { type Backend, type ToolPolicy, applyToolPolicy } from "./backends/types";
import { DEFAULT_MIN_TPS, runDoctor } from "./doctor";
import { describeHardware, detectHardware } from "./hardware";
import { checkAvailability } from "./idle";
import { defaultIdentityFile } from "./identity";
import { log } from "./log";
import { DEFAULT_ORCHESTRATOR_URL, normalizeOrchestratorUrl } from "./url";

// Same-machine convenience: pick up the repo's .env (real env vars still win).
const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv) && !process.env.P2P_SKIP_DOTENV) process.loadEnvFile(rootEnv);

const HELP = `p2pai host agent v${AGENT_VERSION}

Usage: npm run agent -- [detect | doctor] [options]

Commands:
  (none)                   Connect to the orchestrator and serve jobs
  detect                   Print the hardware report and local models, without connecting
  doctor                   Read-only pre-flight check: model server, orchestrator WebSocket, enrollment,
                           availability and a tiny tok/s benchmark, with fixes for anything that fails.
                           Exit code 0 = ready, 1 = something failed. Enrolls nothing, writes nothing.

Options:
  --orchestrator <url>     Orchestrator URL (ws://, wss://, http://, https://)  [env P2P_ORCHESTRATOR_URL, default ws://localhost:8787]
  --join-token <token>     Enrollment token, needed on first connect           [env P2P_JOIN_TOKEN]
  --backend <kind>         ollama | mlx | vllm | openai-compat | mock           [default ollama]
  --backend-url <url>      Backend base URL (ollama: http://127.0.0.1:11434, mlx/openai-compat: http://127.0.0.1:8080, vllm: http://127.0.0.1:8000)
  --backend-api-key <key>  Bearer key for an openai-compat backend (optional)
  --models <a,b>           Only serve these model ids (default: all the backend has). :cloud / -cloud
                           tags run remotely, so they are never served and are rejected here
  --tools <auto|on|off>    Offer models for tool calling (coding agents need it)    [default auto]
                           auto: Ollama models whose /api/show lists "tools"; openai-compat servers: none.
                           on:   also openai-compat models (start the server with tool parsing, e.g.
                                 llama-server --jinja, vllm --enable-auto-tool-choice --tool-call-parser <p>).
                           off:  plain requests only.
  --max-concurrency <n>    Parallel jobs                                        [default 1]
  --require-idle <min>     Only accept jobs after <min> minutes without keyboard/mouse input (0 = always) [default 0]
  --allow-battery          Serve while a MacBook is on battery (default: pause)
  --name <label>           Display name                                         [default hostname]
  --identity-file <path>   Where the node id/secret is stored                   [default ~/.p2pai/identity.json]
  --mock-tps <n>           mock backend: tokens per second                      [default 40]
  --mock-crash-trigger <s> mock backend: exit after 5 tokens when the prompt contains <s> (failover testing)
  --mock-stall-trigger <s> mock backend: never answer a prompt containing <s> (timeout testing)
  --mock-error-trigger <s> mock backend: fail a prompt containing <s> with a retryable error naming a LAN address
  --mock-reject-trigger <s> mock backend: refuse a prompt containing <s> as invalid (non-retryable)
  --mock-tool-trigger <s>  mock backend: call the offered tools when the prompt contains <s>
  --mock-model <id>        mock backend: model id to serve                      [default mock-echo]
  --json                   doctor: print one machine-readable JSON report instead of text
  -h, --help

Exit codes: 0 ok, 1 doctor found a problem, 2 bad options or no identity/join token,
            3 another copy of this node is already connected (only one agent per identity file).
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    orchestrator: { type: "string" },
    "join-token": { type: "string" },
    backend: { type: "string", default: "ollama" },
    "backend-url": { type: "string" },
    "backend-api-key": { type: "string" },
    models: { type: "string" },
    tools: { type: "string", default: "auto" },
    "max-concurrency": { type: "string", default: "1" },
    "require-idle": { type: "string", default: "0" },
    "allow-battery": { type: "boolean", default: false },
    name: { type: "string" },
    "identity-file": { type: "string" },
    "mock-tps": { type: "string", default: "40" },
    "mock-crash-trigger": { type: "string" },
    "mock-stall-trigger": { type: "string" },
    "mock-error-trigger": { type: "string" },
    "mock-reject-trigger": { type: "string" },
    "mock-tool-trigger": { type: "string" },
    "mock-model": { type: "string" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const modelFilter = values.models ? values.models.split(",").map((s) => s.trim()).filter(Boolean) : null;
// `doctor` reports the same problem as a failed check (with the rest of the report) instead of exiting here.
const rejectedCloud = cloudModelIds(modelFilter);
if (rejectedCloud.length && positionals[0] !== "doctor") {
  console.error(cloudModelsRejected(rejectedCloud));
  process.exit(2);
}

function makeBackend(kind: string): Backend {
  const url = values["backend-url"];
  switch (kind) {
    case "ollama":
      return new OllamaBackend(url ?? process.env.OLLAMA_HOST?.replace(/^(?!https?:\/\/)/, "http://") ?? "http://127.0.0.1:11434");
    case "mlx":
    case "openai-compat":
      return new OpenAiCompatBackend(url ?? "http://127.0.0.1:8080", values["backend-api-key"]);
    case "vllm": // OpenAI-compatible; only the default port differs.
      return new OpenAiCompatBackend(url ?? "http://127.0.0.1:8000", values["backend-api-key"]);
    case "mock":
      return new MockBackend({
        tps: Number(values["mock-tps"]),
        crashTrigger: values["mock-crash-trigger"] ?? null,
        stallTrigger: values["mock-stall-trigger"] ?? null,
        errorTrigger: values["mock-error-trigger"] ?? null,
        rejectTrigger: values["mock-reject-trigger"] ?? null,
        toolTrigger: values["mock-tool-trigger"] ?? null,
        model: values["mock-model"],
      });
    default:
      console.error(`Unknown --backend ${kind}. Use ollama | mlx | vllm | openai-compat | mock.`);
      process.exit(2);
  }
}

const int = (name: string, v: string | undefined, min: number) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) {
    console.error(`--${name} must be an integer >= ${min}`);
    process.exit(2);
  }
  return n;
};

const backend = makeBackend(values.backend!);
const toolPolicy = values.tools as ToolPolicy;
if (!["auto", "on", "off"].includes(toolPolicy)) {
  console.error(`Unknown --tools ${values.tools}. Use auto | on | off.`);
  process.exit(2);
}
const orchestratorInput = values.orchestrator ?? process.env.P2P_ORCHESTRATOR_URL;
let orchestratorUrl: string;
try {
  orchestratorUrl = normalizeOrchestratorUrl(orchestratorInput ?? DEFAULT_ORCHESTRATOR_URL);
} catch (err) {
  console.error(`Invalid orchestrator URL ${JSON.stringify(orchestratorInput)}: ${err instanceof Error ? err.message : String(err)}`);
  console.error("Use the URL shown on your Host dashboard, e.g. --orchestrator wss://<orchestrator host>");
  process.exit(2);
}
const joinToken = values["join-token"] ?? process.env.P2P_JOIN_TOKEN ?? null;
const identityFile = values["identity-file"] ?? defaultIdentityFile();
const hardware = await detectHardware();
const idlePolicy = { requireIdleMinutes: int("require-idle", values["require-idle"], 0), allowBattery: values["allow-battery"]! };

if (positionals[0] === "detect") {
  console.log(`Hardware:     ${describeHardware(hardware)}`);
  console.log(`Backend:      ${backend.kind} @ ${backend.url}`);
  try {
    const models = applyToolPolicy(await backend.listModels(), toolPolicy);
    const describe = (m: (typeof models)[number]) => [m.sizeBytes ? `${(m.sizeBytes / 1e9).toFixed(1)} GB` : null, m.tools ? "tools" : null].filter(Boolean).join(", ");
    console.log(`Models:       ${models.length ? models.map((m) => `${m.id}${describe(m) ? ` (${describe(m)})` : ""}`).join(", ") : "(none)"}`);
  } catch (err) {
    console.log(`Models:       backend unreachable (${String(err)})`);
  }
  const a = await checkAvailability(idlePolicy, false);
  console.log(`Availability: ${a.available ? "available" : `not available (${a.reason})`}; idle=${a.idleSeconds ?? "n/a"}s battery=${a.onBattery ?? "n/a"}`);
  console.log(JSON.stringify(hardware, null, 2));
  process.exit(0);
}

if (positionals[0] === "doctor") {
  const minTps = Number(process.env.P2P_MIN_TPS ?? DEFAULT_MIN_TPS);
  const report = await runDoctor({
    agentVersion: AGENT_VERSION,
    hardware,
    backend,
    modelFilter,
    orchestratorUrl,
    orchestratorUrlSource: values.orchestrator ? "flag" : process.env.P2P_ORCHESTRATOR_URL ? "env" : "default",
    joinToken,
    identityFile,
    idlePolicy,
    minTps: Number.isFinite(minTps) && minTps > 0 ? minTps : DEFAULT_MIN_TPS,
    json: values.json!,
    color: !values.json && process.stdout.isTTY === true && !process.env.NO_COLOR && process.stdout.hasColors?.() === true,
  });
  process.exit(report.ok ? 0 : 1);
}

log.info(`p2pai host agent v${AGENT_VERSION}`, { hardware: describeHardware(hardware), backend: `${backend.kind} @ ${backend.url}` });

const agent = new HostAgent({
  url: orchestratorUrl,
  joinToken,
  name: values.name ?? os.hostname(),
  backend,
  modelFilter,
  toolPolicy,
  maxConcurrency: int("max-concurrency", values["max-concurrency"], 1),
  idlePolicy,
  identityFile,
  hardware,
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    log.info(`received ${sig}; draining in-flight jobs (Ctrl+C again to force)`);
    process.once(sig, () => process.exit(1));
    await agent.stop();
    process.exit(0);
  });
}

await agent.start();
