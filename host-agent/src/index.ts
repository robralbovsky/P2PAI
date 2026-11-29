#!/usr/bin/env -S npx tsx
// p2pai host agent CLI.
//   npm run agent -- --backend ollama
//   npm run agent -- --backend mlx --backend-url http://127.0.0.1:8080
//   npm run agent -- detect
import { existsSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HOST_WS_PATH } from "@p2pai/shared";
import { HostAgent, AGENT_VERSION } from "./agent";
import { MockBackend } from "./backends/mock";
import { OllamaBackend } from "./backends/ollama";
import { OpenAiCompatBackend } from "./backends/openai-compat";
import type { Backend } from "./backends/types";
import { describeHardware, detectHardware } from "./hardware";
import { checkAvailability } from "./idle";
import { defaultIdentityFile } from "./identity";
import { log } from "./log";

// Same-machine convenience: pick up the repo's .env (real env vars still win).
const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv) && !process.env.P2P_SKIP_DOTENV) process.loadEnvFile(rootEnv);

const HELP = `p2pai host agent v${AGENT_VERSION}

Usage: npm run agent -- [detect] [options]

Options:
  --orchestrator <url>     Orchestrator URL (ws://, wss://, http://, https://)  [env P2P_ORCHESTRATOR_URL, default ws://localhost:8787]
  --join-token <token>     Enrollment token, needed on first connect           [env P2P_JOIN_TOKEN]
  --backend <kind>         ollama | mlx | openai-compat | mock                  [default ollama]
  --backend-url <url>      Backend base URL (ollama: http://127.0.0.1:11434, mlx/openai-compat: http://127.0.0.1:8080)
  --backend-api-key <key>  Bearer key for an openai-compat backend (optional)
  --models <a,b>           Only serve these model ids (default: all the backend has)
  --max-concurrency <n>    Parallel jobs                                        [default 1]
  --require-idle <min>     Only accept jobs after <min> minutes without keyboard/mouse input (0 = always) [default 0]
  --allow-battery          Serve while a MacBook is on battery (default: pause)
  --name <label>           Display name                                         [default hostname]
  --identity-file <path>   Where the node id/secret is stored                   [default ~/.p2pai/identity.json]
  --mock-tps <n>           mock backend: tokens per second                      [default 40]
  --mock-crash-trigger <s> mock backend: exit after 5 tokens when the prompt contains <s> (failover testing)
  -h, --help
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
    "max-concurrency": { type: "string", default: "1" },
    "require-idle": { type: "string", default: "0" },
    "allow-battery": { type: "boolean", default: false },
    name: { type: "string" },
    "identity-file": { type: "string" },
    "mock-tps": { type: "string", default: "40" },
    "mock-crash-trigger": { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

function normalizeUrl(input: string): string {
  const u = new URL(input.includes("://") ? input : `ws://${input}`);
  if (u.protocol === "http:") u.protocol = "ws:";
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.pathname === "/" || u.pathname === "") u.pathname = HOST_WS_PATH;
  return u.toString().replace(/\/$/, "");
}

function makeBackend(kind: string): Backend {
  const url = values["backend-url"];
  switch (kind) {
    case "ollama":
      return new OllamaBackend(url ?? process.env.OLLAMA_HOST?.replace(/^(?!https?:\/\/)/, "http://") ?? "http://127.0.0.1:11434");
    case "mlx":
    case "openai-compat":
      return new OpenAiCompatBackend(url ?? "http://127.0.0.1:8080", values["backend-api-key"]);
    case "mock":
      return new MockBackend({ tps: Number(values["mock-tps"]), crashTrigger: values["mock-crash-trigger"] ?? null });
    default:
      console.error(`Unknown --backend ${kind}. Use ollama | mlx | openai-compat | mock.`);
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
const hardware = await detectHardware();
const idlePolicy = { requireIdleMinutes: int("require-idle", values["require-idle"], 0), allowBattery: values["allow-battery"]! };

if (positionals[0] === "detect") {
  console.log(`Hardware:     ${describeHardware(hardware)}`);
  console.log(`Backend:      ${backend.kind} @ ${backend.url}`);
  try {
    const models = await backend.listModels();
    console.log(`Models:       ${models.length ? models.map((m) => `${m.id}${m.sizeBytes ? ` (${(m.sizeBytes / 1e9).toFixed(1)} GB)` : ""}`).join(", ") : "(none)"}`);
  } catch (err) {
    console.log(`Models:       backend unreachable (${String(err)})`);
  }
  const a = await checkAvailability(idlePolicy, false);
  console.log(`Availability: ${a.available ? "available" : `not available (${a.reason})`}; idle=${a.idleSeconds ?? "n/a"}s battery=${a.onBattery ?? "n/a"}`);
  console.log(JSON.stringify(hardware, null, 2));
  process.exit(0);
}

log.info(`p2pai host agent v${AGENT_VERSION}`, { hardware: describeHardware(hardware), backend: `${backend.kind} @ ${backend.url}` });

const agent = new HostAgent({
  url: normalizeUrl(values.orchestrator ?? process.env.P2P_ORCHESTRATOR_URL ?? "ws://localhost:8787"),
  joinToken: values["join-token"] ?? process.env.P2P_JOIN_TOKEN ?? null,
  name: values.name ?? os.hostname(),
  backend,
  modelFilter: values.models ? values.models.split(",").map((s) => s.trim()).filter(Boolean) : null,
  maxConcurrency: int("max-concurrency", values["max-concurrency"], 1),
  idlePolicy,
  identityFile: values["identity-file"] ?? defaultIdentityFile(),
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
