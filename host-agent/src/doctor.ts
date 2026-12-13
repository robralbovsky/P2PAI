// `npm run agent -- doctor`: read-only pre-flight check of everything the agent needs.
// Nothing here enrolls, sends a `hello`, writes files or changes settings:
//   - the model server is only asked for its model list and one tiny completion;
//   - the orchestrator only sees a WebSocket handshake + ping, then a normal close (no hello, so no node,
//     no ledger row, nothing for the verifier to look at);
//   - the identity file is read, never written.
// Output is plain ASCII ([PASS]/[FAIL] tags, commands on their own lines) so it reads the same and copies
// cleanly in bash, zsh, Windows PowerShell 5.1 and cmd.exe. Every check is a function with injectable
// inputs so test/doctor.test.ts can drive it without real servers.
import { randomInt } from "node:crypto";
import WebSocket from "ws";
import { type HardwareInfo, type ModelInfo, toHttpUrl } from "@p2pai/shared";
import { JOIN_TOKEN_PREFIX } from "@p2pai/shared/keys";
import { OLLAMA_CLOUD_HINT, OllamaBackend, cloudModelIds, cloudModelsRejected } from "./backends/ollama";
import { OpenAiCompatBackend } from "./backends/openai-compat";
import type { Backend } from "./backends/types";
import { describeHardware } from "./hardware";
import { identityUrls, loadIdentity } from "./identity";
import { type IdlePolicy, checkAvailability } from "./idle";

export type CheckStatus = "pass" | "warn" | "fail" | "skip";

/** One troubleshooting step. `run` is a command printed on its own line so it can be copied as is. */
export interface Fix {
  say: string;
  run?: string;
}

export interface CheckResult {
  id: "node" | "backend" | "orchestrator" | "enrollment" | "availability" | "throughput";
  title: string;
  status: CheckStatus;
  summary: string;
  /** Informational lines (e.g. the model list), shown for every status. */
  details: string[];
  /** Actionable steps, shown for warn/fail. */
  fixes: Fix[];
  data?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  agentVersion: string;
  hardware: string;
  backend: { kind: string; url: string };
  orchestrator: string;
  checks: CheckResult[];
}

/** The orchestrator's verifier default (`P2P_MIN_TPS`); slower nodes fail verification and get no traffic. */
export const DEFAULT_MIN_TPS = 3;
/** The orchestrator ignores tok/s measured over fewer completion tokens (`measuredTps`). */
export const MIN_MEASURED_TOKENS = 8;
export const MIN_NODE_VERSION: [number, number] = [22, 13];

const agentCmd = (args: string) => `npm run agent -- ${args}`.trimEnd();
const result = (r: Omit<CheckResult, "details" | "fixes"> & Partial<Pick<CheckResult, "details" | "fixes">>): CheckResult => ({
  details: [],
  fixes: [],
  ...r,
});

// ── Error classification ────────────────────────────────────────────────────

export interface ErrInfo {
  /** Node/libuv/TLS code (ECONNREFUSED, ENOTFOUND, CERT_HAS_EXPIRED, ...), ETIMEDOUT for timeouts, else null. */
  code: string | null;
  /** HTTP status from a backend error or a failed WebSocket upgrade. */
  httpStatus: number | null;
  message: string;
}

export function errorInfo(err: unknown): ErrInfo {
  type E = { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  const e = (err ?? {}) as E;
  const cause = (e.cause ?? {}) as E;
  // fetch() wraps the socket error in `cause`; dual-stack connects to `localhost` wrap it in AggregateError.errors.
  const nested = [e, cause, ...(Array.isArray(cause.errors) ? (cause.errors as E[]) : []), ...(Array.isArray(e.errors) ? (e.errors as E[]) : [])];
  let code = nested.map((x) => x?.code).find((c): c is string => typeof c === "string") ?? null;
  const own = typeof e.message === "string" && e.message ? e.message : String(err);
  const message = typeof cause.message === "string" && cause.message && cause.message !== own ? `${own}: ${cause.message}` : own;
  if (!code && (e.name === "TimeoutError" || cause.name === "TimeoutError" || /timed out|timeout/i.test(message))) code = "ETIMEDOUT";
  const status = /(?:HTTP|Unexpected server response:)\s*(\d{3})\b/.exec(message)?.[1];
  return { code, httpStatus: status ? Number(status) : null, message };
}

const isTlsError = (code: string | null) =>
  !!code && /^(CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_TLS|ERR_SSL|EPROTO|ERR_OSSL)/.test(code);

// ── 1. Node.js ──────────────────────────────────────────────────────────────

export function checkNodeVersion(version: string = process.versions.node): CheckResult {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [needMajor, needMinor] = MIN_NODE_VERSION;
  const ok = major > needMajor || (major === needMajor && minor >= needMinor);
  return result({
    id: "node",
    title: "Node.js",
    status: ok ? "pass" : "fail",
    summary: ok ? `v${version}` : `v${version} is too old (need ${needMajor}.${needMinor} or newer)`,
    fixes: ok
      ? []
      : [
          { say: "Install the current Node.js LTS from https://nodejs.org (or with your package manager), then open a new terminal." },
          { say: "Check the version the terminal picks up:", run: "node --version" },
        ],
  });
}

// ── 2. Local model server ───────────────────────────────────────────────────

/** Another local model server to look for when the configured one is unreachable. */
export interface ServerCandidate {
  label: string;
  /** Agent flags that select it. */
  flags: string;
  backend: Backend;
}

export function localServerCandidates(): ServerCandidate[] {
  return [
    { label: "Ollama", flags: "--backend ollama", backend: new OllamaBackend("http://127.0.0.1:11434") },
    { label: "an OpenAI-compatible server (mlx_lm.server / llama.cpp)", flags: "--backend openai-compat --backend-url http://127.0.0.1:8080", backend: new OpenAiCompatBackend("http://127.0.0.1:8080") },
    { label: "vLLM", flags: "--backend vllm", backend: new OpenAiCompatBackend("http://127.0.0.1:8000") },
    { label: "LM Studio", flags: "--backend openai-compat --backend-url http://127.0.0.1:1234", backend: new OpenAiCompatBackend("http://127.0.0.1:1234") },
  ];
}

const origin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
};

function describeModel(m: ModelInfo): string {
  const extra = [m.sizeBytes ? `${(m.sizeBytes / 1e9).toFixed(1)} GB` : null, m.quantization, m.moe ? "MoE" : null].filter(Boolean);
  return extra.length ? `${m.id} (${extra.join(", ")})` : m.id;
}

function startServerFixes(backend: Backend, platform: NodeJS.Platform): Fix[] {
  if (backend.kind === "ollama") {
    const start: Fix =
      platform === "darwin"
        ? { say: "Start Ollama: open the Ollama app (menu bar), or run this in a separate terminal and leave it open:", run: "ollama serve" }
        : platform === "win32"
          ? { say: "Start Ollama from the Start menu (it runs in the system tray), or run this in a separate terminal and leave it open:", run: "ollama serve" }
          : { say: "Start Ollama in a separate terminal (or `sudo systemctl start ollama` if it was installed as a service):", run: "ollama serve" };
    return [
      start,
      { say: "Not installed yet? Download it from https://ollama.com/download, then pull a model:", run: "ollama pull llama3.2:3b" },
      { say: "Ollama on another port or machine? Point the agent at it with --backend-url http://127.0.0.1:<port>." },
    ];
  }
  return [
    {
      say:
        "Start your model server and leave it running. MLX (Apple Silicon): `mlx_lm.server --model mlx-community/Llama-3.2-3B-Instruct-4bit --port 8080`; " +
        "vLLM: `vllm serve <model> --port 8000`; LM Studio: Developer tab > Start Server (port 1234).",
    },
    { say: "Then point the agent at its port with --backend-url http://127.0.0.1:<port> (for vLLM on its default port 8000, --backend vllm is enough)." },
  ];
}

function backendErrorFixes(backend: Backend, info: ErrInfo, platform: NodeJS.Platform): Fix[] {
  const fixes: Fix[] = [];
  if (info.httpStatus === 401 || info.httpStatus === 403) {
    fixes.push({ say: `The server at ${backend.url} wants an API key: pass it with --backend-api-key <key>.` });
  } else if (info.httpStatus !== null && info.httpStatus >= 500) {
    fixes.push({ say: `The model server answered HTTP ${info.httpStatus}: it is running but unhealthy. Check its own log window, or restart it.` });
  } else if (info.httpStatus !== null || (info.code === null && !/fetch failed/i.test(info.message))) {
    fixes.push({
      say:
        `Something answers at ${backend.url}, but not the ${backend.kind} API. Check --backend and --backend-url: ` +
        "Ollama listens on :11434, mlx_lm.server and llama.cpp on :8080, vLLM on :8000, LM Studio on :1234.",
    });
  } else {
    fixes.push(...startServerFixes(backend, platform));
  }
  if (/\/\/localhost[:/]/.test(backend.url)) {
    fixes.push({ say: "Your --backend-url uses `localhost`; some servers only listen on IPv4. Try http://127.0.0.1:<port> instead." });
  }
  return fixes;
}

export interface BackendCheckOptions {
  backend: Backend;
  modelFilter: string[] | null;
  platform?: NodeJS.Platform;
  /** Probed only when the configured server is unreachable. */
  candidates?: ServerCandidate[];
}

/** Returns the models the agent would serve (after --models), for the throughput check. */
export async function checkBackend(o: BackendCheckOptions): Promise<{ result: CheckResult; models: ModelInfo[] }> {
  const { backend } = o;
  const platform = o.platform ?? process.platform;
  const base = { id: "backend" as const, title: "Model server", data: { kind: backend.kind, url: backend.url } };
  // Same rule the agent enforces at startup: a cloud tag in --models is an error, not a model to serve.
  const rejectedCloud = cloudModelIds(o.modelFilter);
  if (rejectedCloud.length) {
    return {
      result: result({
        ...base,
        status: "fail",
        summary: `--models lists :cloud / -cloud models (${rejectedCloud.join(", ")}); VRAMGrid only hosts local GPU models`,
        fixes: [
          { say: cloudModelsRejected(rejectedCloud) },
          ...(backend.kind === "ollama" ? [{ say: "Download a local model (about 2 GB; any chat model works):", run: "ollama pull llama3.2:3b" }] : []),
        ],
        data: { ...base.data, rejectedCloud },
      }),
      models: [],
    };
  }
  let all: ModelInfo[];
  try {
    all = await backend.listModels();
  } catch (err) {
    const info = errorInfo(err);
    const fixes = backendErrorFixes(backend, info, platform);
    // Maybe the host runs a different server than the flags say: look on the usual local ports.
    const others = (o.candidates ?? []).filter((c) => origin(c.backend.url) !== origin(backend.url));
    const found = await Promise.all(others.map(async (c) => ({ c, models: await c.backend.listModels().catch(() => null) })));
    for (const { c, models } of found) {
      if (!models) continue;
      fixes.unshift({
        say: `Found ${c.label} at ${c.backend.url} with ${models.length} model(s)${models.length ? `: ${models.slice(0, 3).map((m) => m.id).join(", ")}${models.length > 3 ? ", ..." : ""}` : ""}. Use it with:`,
        run: agentCmd(`doctor ${c.flags}`),
      });
    }
    return {
      result: result({
        ...base,
        status: "fail",
        summary: `cannot reach ${backend.kind} at ${backend.url} (${info.code ?? (info.httpStatus ? `HTTP ${info.httpStatus}` : info.message)})`,
        fixes,
        data: { ...base.data, error: info },
      }),
      models: [],
    };
  }

  const served = o.modelFilter ? all.filter((m) => o.modelFilter!.includes(m.id)) : all;
  const missing = o.modelFilter ? o.modelFilter.filter((id) => !all.some((m) => m.id === id)) : [];
  const hiddenCloud = backend instanceof OllamaBackend ? backend.hiddenCloudModels : [];
  const details = [
    ...all.map((m) => `${describeModel(m)}${o.modelFilter && !o.modelFilter.includes(m.id) ? "  [not served: excluded by --models]" : ""}`),
    ...hiddenCloud.map((id) => `${id}  [not served: Ollama cloud proxy, runs on ollama.com, not on this machine]`),
  ];
  const data = { ...base.data, models: all.map((m) => m.id), served: served.map((m) => m.id), ...(hiddenCloud.length ? { hiddenCloud } : {}) };

  if (!all.length) {
    const onlyCloud = hiddenCloud.length > 0;
    return {
      result: result({
        ...base,
        status: "fail",
        summary: onlyCloud
          ? `${backend.kind} at ${backend.url} only has :cloud models, which run remotely on ollama.com (no local models)`
          : `${backend.kind} is running at ${backend.url} but has no chat models`,
        details,
        fixes: onlyCloud
          ? [
              { say: OLLAMA_CLOUD_HINT },
              { say: "Download a local model (about 2 GB; any chat model works):", run: "ollama pull llama3.2:3b" },
            ]
          : backend.kind === "ollama"
            ? [{ say: "Download a model (about 2 GB; any chat model works):", run: "ollama pull llama3.2:3b" }]
            : [{ say: "Load a model into your server (e.g. start it with --model <id>), then run the doctor again." }],
        data,
      }),
      models: [],
    };
  }
  if (!served.length) {
    return {
      result: result({
        ...base,
        status: "fail",
        summary: `none of the --models you listed are on the server (${o.modelFilter!.join(", ")})`,
        details,
        fixes: [{ say: "Use ids exactly as listed above (case-sensitive, including the :tag), or drop --models to serve them all." }],
        data,
      }),
      models: [],
    };
  }
  const warnings: Fix[] = [];
  if (missing.length) warnings.push({ say: `--models lists ${missing.join(", ")}, which the server does not have. Check the spelling against the list above.` });
  if (backend.kind === "mock") warnings.push({ say: "The mock backend is for testing only. Real hosts use --backend ollama, mlx, vllm or openai-compat." });
  return {
    result: result({
      ...base,
      status: warnings.length ? "warn" : "pass",
      summary: `${backend.kind} at ${backend.url}: ${served.length} model(s) to serve`,
      details,
      fixes: warnings,
      data,
    }),
    models: served,
  };
}

// ── 3. Orchestrator connectivity ────────────────────────────────────────────

export interface OrchestratorCheckOptions {
  /** Normalized ws(s)://.../ws/host URL. */
  url: string;
  /** Where the URL came from; a default URL gets a hint to pass the real one. */
  source: "flag" | "env" | "default";
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const isLoopback = (host: string) => host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");

function orchestratorFixes(o: OrchestratorCheckOptions, info: ErrInfo, closed: { code: number; reason: string } | null): Fix[] {
  const u = new URL(o.url);
  const local = isLoopback(u.hostname);
  const port = u.port || (u.protocol === "wss:" ? "443" : "80");
  const health = `${toHttpUrl(`${u.protocol}//${u.host}`)}/health`;
  const fixes: Fix[] = [];
  const useDashboardUrl: Fix = {
    say: "Use the orchestrator URL exactly as shown on your Host dashboard (the agent adds /ws/host itself):",
    run: agentCmd("doctor --orchestrator wss://<orchestrator host from the dashboard>"),
  };

  if (closed) {
    fixes.push(
      closed.code === 1012 || closed.code === 1001
        ? { say: "The orchestrator is restarting. Nothing to fix on this machine; run the doctor again in a minute." }
        : { say: `The orchestrator accepted the connection, then closed it (code ${closed.code}${closed.reason ? `: ${closed.reason}` : ""}). Run the doctor again; if it keeps happening, contact the operator.` },
    );
  } else if (info.httpStatus !== null) {
    const s = info.httpStatus;
    if (s === 502 || s === 503 || s === 504 || (s >= 520 && s <= 530)) {
      fixes.push({ say: `${u.host} answered HTTP ${s}: the orchestrator behind it is down or restarting. Nothing to fix on this machine; try again in a few minutes.` });
    } else if (s === 401 || s === 403) {
      fixes.push({ say: `Blocked with HTTP ${s} before reaching the orchestrator (a proxy or access policy). If you are on a work network, try another network.` });
    } else {
      fixes.push({ say: `${u.host} answered HTTP ${s}, so it is a web server but not the agent endpoint.` }, useDashboardUrl);
    }
  } else if (info.code === "ECONNREFUSED") {
    fixes.push(
      local
        ? o.source === "default"
          ? { say: `Nothing is listening on ${u.host}: no --orchestrator was given, so the doctor tried a local development orchestrator.` }
          : { say: `Nothing is listening on ${u.host}. For local development start one with \`npm run orchestrator\`.` }
        : { say: `${u.hostname} refused the connection on port ${port}: the port in the URL is wrong, or the orchestrator is down.` },
      useDashboardUrl,
    );
  } else if (info.code === "ENOTFOUND" || info.code === "EAI_AGAIN" || info.code === "EAI_NONAME") {
    fixes.push(
      { say: `${u.hostname} does not resolve. Check the URL for typos and that this machine is online.` },
      { say: `Test it in a browser: ${health} should show {"ok":true,...}.` },
    );
  } else if (isTlsError(info.code)) {
    fixes.push(
      { say: `The TLS certificate check failed (${info.code}). Usually an antivirus or a company proxy is inspecting HTTPS, or the system clock is wrong.` },
      { say: "Fix the clock, let the antivirus/proxy pass this host through, or set the NODE_EXTRA_CA_CERTS environment variable to the proxy's root certificate file." },
    );
    if (u.protocol === "wss:" && local) fixes.push({ say: "A local development orchestrator has no TLS: use ws://localhost:8787." });
  } else if (info.code === "ECONNRESET" || /socket hang up/i.test(info.message)) {
    fixes.push(
      { say: `${u.host} cut the connection during the handshake. Usually the URL has an extra path, the orchestrator is shutting down, or a firewall/proxy resets WebSockets.` },
      useDashboardUrl,
    );
  } else if (info.code === "ETIMEDOUT" || info.code === "ENETUNREACH" || info.code === "EHOSTUNREACH") {
    fixes.push(
      { say: `No answer from ${u.hostname}:${port}. A firewall, VPN, antivirus or network filter may be blocking outbound connections from Node.js${process.platform === "win32" ? " (node.exe)" : ""}.` },
      { say: `Open ${health} in a browser. If it loads, something on this machine blocks Node.js; allow it. If it does not, the network blocks it: try another network (e.g. a phone hotspot).` },
    );
  } else {
    fixes.push({ say: `Unexpected error: ${info.message}` }, useDashboardUrl);
  }

  const env = o.env ?? process.env;
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (proxy) {
    fixes.push({ say: "A proxy is configured (HTTPS_PROXY/HTTP_PROXY), but the agent connects directly and does not use it. On a network that only allows proxied traffic the agent cannot connect." });
  }
  return fixes;
}

export function checkOrchestrator(o: OrchestratorCheckOptions): Promise<CheckResult> {
  const timeoutMs = o.timeoutMs ?? 10_000;
  const now = o.now ?? (() => performance.now());
  const base = { id: "orchestrator" as const, title: "Orchestrator", data: { url: o.url } as Record<string, unknown> };
  const u = new URL(o.url);

  return new Promise((resolve) => {
    const started = now();
    let openedAt: number | null = null;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let ws: WebSocket | null = null;

    const finish = (r: CheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Normal close: the orchestrator sees a socket that never said hello and forgets it.
      if (ws?.readyState === WebSocket.OPEN) ws.close(1000, "doctor");
      else if (ws?.readyState === WebSocket.CONNECTING) ws.terminate();
      resolve(r);
    };
    const fail = (info: ErrInfo, closed: { code: number; reason: string } | null = null) =>
      finish(
        result({
          ...base,
          status: "fail",
          summary: closed
            ? `connection closed by the orchestrator (code ${closed.code}) before answering a ping`
            : `cannot open a WebSocket to ${o.url} (${info.code ?? (info.httpStatus ? `HTTP ${info.httpStatus}` : info.message)})`,
          fixes: orchestratorFixes(o, info, closed),
          data: { ...base.data, error: info, closed },
        }),
      );

    // Covers DNS + TCP + TLS + upgrade (handshakeTimeout) and the ping round trip.
    timer = setTimeout(
      () => fail({ code: "ETIMEDOUT", httpStatus: null, message: `no ${openedAt === null ? "handshake" : "pong"} within ${timeoutMs} ms` }),
      timeoutMs + 1_000,
    );
    try {
      ws = new WebSocket(o.url, { handshakeTimeout: timeoutMs, maxPayload: 64 * 1024 });
    } catch (err) {
      return fail(errorInfo(err));
    }

    ws.on("open", () => {
      openedAt = now();
      ws!.ping();
    });
    ws.on("pong", () => {
      const handshakeMs = Math.round((openedAt ?? now()) - started);
      const rttMs = Math.round(now() - (openedAt ?? now()));
      const fixes: Fix[] = [];
      if (u.protocol === "ws:" && !isLoopback(u.hostname)) {
        fixes.push({ say: "This connection is not encrypted (ws://). Use the wss:// URL from your Host dashboard unless this is a private test network." });
      }
      if (o.source === "default") {
        fixes.push({ say: "Connected to the default local development orchestrator. To join the public network, pass --orchestrator with the URL from your Host dashboard." });
      }
      finish(
        result({
          ...base,
          status: fixes.length ? "warn" : "pass",
          summary: `WebSocket handshake ${handshakeMs} ms, ping round trip ${rttMs} ms`,
          details: [o.url],
          fixes,
          data: { ...base.data, handshakeMs, rttMs },
        }),
      );
    });
    ws.on("close", (code, reason) => fail({ code: null, httpStatus: null, message: "closed" }, { code, reason: reason.toString() }));
    // Stays attached after finish(): a late error from terminate() must not become an unhandled 'error' event.
    ws.on("error", (err) => fail(errorInfo(err)));
  });
}

// ── 4. Enrollment ───────────────────────────────────────────────────────────

export function checkEnrollment(o: { identityFile: string; url: string; joinToken: string | null }): CheckResult {
  const base = { id: "enrollment" as const, title: "Enrollment" };
  const identity = loadIdentity(o.identityFile, o.url);
  if (identity) {
    return result({
      ...base,
      status: "pass",
      summary: `enrolled as node ${identity.nodeId}`,
      details: [`identity: ${o.identityFile}`, ...(o.joinToken ? ["a join token is also set; it is only used if the saved identity stops working"] : [])],
      data: { nodeId: identity.nodeId, identityFile: o.identityFile },
    });
  }
  if (o.joinToken) {
    const looksRight = o.joinToken.startsWith(JOIN_TOKEN_PREFIX) && o.joinToken.length > JOIN_TOKEN_PREFIX.length + 20;
    return looksRight
      ? result({
          ...base,
          status: "pass",
          summary: "not enrolled yet; the join token will enroll this machine on first connect",
          details: ["the orchestrator checks the token itself when the agent connects (the doctor does not use it up)"],
        })
      : result({
          ...base,
          status: "fail",
          summary: `the join token does not look right (join tokens start with ${JOIN_TOKEN_PREFIX})`,
          fixes: [
            { say: "Copy the whole token from the Host dashboard. API keys (sk-p2p-...) are for buying inference, not for hosts." },
            { say: "Tokens are shown only once; if you lost it, generate a new one on the Host dashboard." },
          ],
        });
  }
  const others = identityUrls(o.identityFile);
  return result({
    ...base,
    status: "warn",
    summary: "not enrolled with this orchestrator and no join token given",
    details: others.length ? [`this machine is enrolled with: ${others.join(", ")}`] : [],
    fixes: [
      ...(others.length ? [{ say: "If one of those is the same network, pass exactly that URL with --orchestrator." }] : []),
      { say: "Generate a join token on the Host dashboard and pass it the first time you connect:", run: agentCmd(`--orchestrator ${o.url.replace(/\/ws\/host$/, "")} --join-token <your join token>`) },
    ],
  });
}

// ── 5. Availability ─────────────────────────────────────────────────────────

export async function checkAvailabilityNow(policy: IdlePolicy): Promise<CheckResult> {
  const a = await checkAvailability(policy, false);
  const base = { id: "availability" as const, title: "Availability", data: { ...a } };
  if (a.available) return result({ ...base, status: "pass", summary: policy.requireIdleMinutes ? `available (idle ${Math.round(a.idleSeconds ?? 0)} s)` : "available for jobs" });
  const reason = a.reason ?? "unknown";
  const fixes: Fix[] = /battery/.test(reason)
    ? [{ say: "Plug in the power adapter, or add --allow-battery to serve on battery." }]
    : /user active/.test(reason)
      ? [{ say: `Expected while you use the machine: with --require-idle ${policy.requireIdleMinutes} the agent only takes jobs after ${policy.requireIdleMinutes} min without keyboard/mouse input.` }]
      : /CPU/.test(reason)
        ? [{ say: "Another program is using most of the CPU. Close it, or wait until it finishes." }]
        : [];
  return result({ ...base, status: "warn", summary: `not taking jobs right now: ${reason}`, fixes });
}

// ── 6. Throughput ───────────────────────────────────────────────────────────

const normalize = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const NONCE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const makeNonce = () => [4, 4].map((n) => Array.from({ length: n }, () => NONCE_ALPHABET[randomInt(NONCE_ALPHABET.length)]).join("")).join("-");

export interface ThroughputOptions {
  backend: Backend;
  /** Models the agent would serve; the smallest is benchmarked, like the orchestrator's verifier does. */
  models: ModelInfo[];
  minTps?: number;
  maxTokens?: number;
  /** Covers a cold model load from disk. */
  firstTokenTimeoutMs?: number;
  stallTimeoutMs?: number;
  nonce?: string;
  now?: () => number;
  /** Called before the (possibly slow) run starts, e.g. to print a progress line. */
  onStart?: (model: ModelInfo) => void;
}

/**
 * The smallest model with real weights on disk (size > 0), so the cold load is quick and stays under the
 * first-token timeout. Unknown/zero sizes (some openai-compat servers report none) only as a last resort.
 */
export function pickBenchmarkModel(models: readonly ModelInfo[]): ModelInfo | undefined {
  const local = models.filter((m) => (m.sizeBytes ?? 0) > 0).sort((a, b) => a.sizeBytes! - b.sizeBytes!);
  return local[0] ?? models[0];
}

/**
 * A miniature of the orchestrator's verification benchmark: same prompt shape (echo a random code,
 * then count), temperature 0, smallest model; decode speed measured the same way
 * ((completion tokens - 1) / (last token - first token)), so cold-load time does not count.
 */
export async function checkThroughput(o: ThroughputOptions): Promise<CheckResult> {
  const minTps = o.minTps ?? DEFAULT_MIN_TPS;
  const now = o.now ?? (() => performance.now());
  const base = { id: "throughput" as const, title: "Throughput" };
  const model = pickBenchmarkModel(o.models);
  if (!model) return result({ ...base, status: "skip", summary: "skipped: no model to benchmark (fix the model server first)" });
  o.onStart?.(model);

  const code = o.nonce ?? makeNonce();
  const firstTokenTimeoutMs = o.firstTokenTimeoutMs ?? 120_000;
  const stallTimeoutMs = o.stallTimeoutMs ?? 30_000;
  const controller = new AbortController();
  // Assigned from callbacks; the casts stop TS from narrowing these to their initial `null`.
  let timedOut = null as "first token" | "stall" | null;
  let timer: NodeJS.Timeout | undefined;
  const arm = (ms: number, phase: "first token" | "stall") => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = phase;
      controller.abort();
    }, ms);
  };

  const started = now();
  let firstAt = null as number | null;
  let lastAt = null as number | null;
  let deltas = 0;
  let text = "";
  let usageTokens: number | null = null;
  let error: ErrInfo | null = null;
  arm(firstTokenTimeoutMs, "first token");
  try {
    const r = await o.backend.generate(
      {
        model: model.id,
        messages: [
          { role: "system", content: "You are a precise assistant. Follow the instructions exactly." },
          { role: "user", content: `Write the code ${code} on the first line. On the second line write the numbers from 1 to 10 separated by spaces. Output nothing else.` },
        ],
        params: { temperature: 0, max_tokens: o.maxTokens ?? 32, seed: 7 },
        continuation: null,
      },
      (delta) => {
        const t = now();
        firstAt ??= t;
        lastAt = t;
        deltas++;
        text += delta;
        arm(stallTimeoutMs, "stall");
      },
      controller.signal,
    );
    usageTokens = r.usage?.completionTokens ?? null;
  } catch (err) {
    error = errorInfo(err);
  } finally {
    clearTimeout(timer);
  }

  const ttftMs = firstAt === null ? null : Math.round(firstAt - started);
  const completionTokens = usageTokens ?? deltas;
  const seconds = firstAt !== null && lastAt !== null ? (lastAt - firstAt) / 1000 : 0;
  const tps = completionTokens >= MIN_MEASURED_TOKENS && seconds > 0.05 ? (completionTokens - 1) / seconds : null;
  const nonceEchoed = normalize(text).includes(normalize(code));
  const data = { model: model.id, tps, minTps, ttftMs, completionTokens, nonceEchoed };
  const details = [
    ...(ttftMs !== null && ttftMs > 5_000 ? [`first token after ${(ttftMs / 1000).toFixed(1)} s (cold model load; later requests start faster)`] : []),
  ];
  const tryDirect: Fix =
    o.backend.kind === "ollama"
      ? { say: "Try the model by hand to see its error:", run: `ollama run ${model.id} hello` }
      : { say: "Check the model server's own log window for the error." };

  if (timedOut === "first token") {
    return result({
      ...base,
      status: "fail",
      summary: `${model.id}: no output within ${Math.round(firstTokenTimeoutMs / 1000)} s`,
      details,
      fixes: [
        { say: "The model may be too large for this machine's memory and is swapping. Pick a smaller one (e.g. llama3.2:3b) or serve only small ones with --models." },
        tryDirect,
      ],
      data,
    });
  }
  if (timedOut === "stall" || error) {
    return result({
      ...base,
      status: "fail",
      summary: timedOut === "stall" ? `${model.id}: output stalled for ${Math.round(stallTimeoutMs / 1000)} s` : `${model.id}: inference failed (${error!.message})`,
      details,
      fixes: [tryDirect, { say: "If the model needs more memory than this machine has, serve a smaller one with --models." }],
      data: { ...data, error },
    });
  }
  if (!nonceEchoed) {
    return result({
      ...base,
      status: "fail",
      summary: `${model.id} did not follow the verification prompt (output: ${JSON.stringify(text.slice(0, 60))})`,
      details,
      fixes: [
        { say: "The orchestrator verifies hosts with a prompt like this one, so this node would fail verification and get no jobs." },
        { say: "Use an instruction-tuned chat model (names usually contain 'instruct' or are Ollama chat models like llama3.2:3b), not a base, code-completion or embedding model." },
        { say: "Or keep this model out of what you serve with --models <other model ids>." },
      ],
      data,
    });
  }
  if (tps === null) {
    return result({
      ...base,
      status: "warn",
      summary: `${model.id}: only ${completionTokens} token(s) produced, too few to measure speed (need ${MIN_MEASURED_TOKENS})`,
      details,
      fixes: [{ say: "The model stopped very early. It still works, but the orchestrator cannot measure it either; a different chat model usually fixes this." }],
      data,
    });
  }
  const summary = `${model.id}: ${tps.toFixed(1)} tok/s (minimum ${minTps}), ${completionTokens} tokens, first token ${ttftMs} ms`;
  if (tps < minTps) {
    return result({
      ...base,
      status: "fail",
      summary,
      details,
      fixes: [
        { say: `The orchestrator only routes to nodes that decode at least ${minTps} tok/s.` },
        { say: "Use a smaller or more quantized model (e.g. llama3.2:3b at 4-bit), and close memory-hungry apps." },
        o.backend.kind === "ollama"
          ? { say: "Check the model runs on the GPU: the PROCESSOR column should say 100% GPU.", run: "ollama ps" }
          : { say: "Check that your server runs the model on the GPU (Metal/CUDA), not the CPU." },
      ],
      data,
    });
  }
  return result({ ...base, status: "pass", summary, details, data });
}

// ── Report ──────────────────────────────────────────────────────────────────

const TAGS: Record<CheckStatus, { text: string; color: number }> = {
  pass: { text: "[PASS]", color: 32 },
  warn: { text: "[WARN]", color: 33 },
  fail: { text: "[FAIL]", color: 31 },
  skip: { text: "[SKIP]", color: 90 },
};

export function formatCheck(c: CheckResult, color = false): string {
  const tag = TAGS[c.status];
  const lines = [`${color ? `\x1b[${tag.color}m${tag.text}\x1b[0m` : tag.text} ${c.title.padEnd(13)} ${c.summary}`];
  const pad = " ".repeat(7);
  for (const d of c.details) lines.push(`${pad}  ${d}`);
  if (c.fixes.length && c.status !== "pass") {
    lines.push(`${pad}How to fix:`);
    for (const f of c.fixes) {
      lines.push(`${pad}- ${f.say}`);
      if (f.run) lines.push(`${pad}    ${f.run}`);
    }
  }
  return lines.join("\n");
}

export function formatSummary(checks: CheckResult[]): string {
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  if (fails) {
    return `${fails} check(s) failed${warns ? `, ${warns} warning(s)` : ""}. Fix the [FAIL] items above (top to bottom), then run the doctor again.`;
  }
  return `${warns ? `No failures, ${warns} warning(s). ` : "All checks passed. "}Ready to host: run the same command without "doctor" to start the agent.`;
}

export interface DoctorOptions {
  agentVersion: string;
  hardware: HardwareInfo;
  backend: Backend;
  modelFilter: string[] | null;
  orchestratorUrl: string;
  orchestratorUrlSource: OrchestratorCheckOptions["source"];
  joinToken: string | null;
  identityFile: string;
  idlePolicy: IdlePolicy;
  minTps?: number;
  json?: boolean;
  color?: boolean;
  out?: (line: string) => void;
  candidates?: ServerCandidate[];
}

/** Runs every check, printing each as it completes (text mode) or one JSON report at the end. */
export async function runDoctor(o: DoctorOptions): Promise<DoctorReport> {
  const out = o.out ?? ((l: string) => console.log(l));
  const text = !o.json;
  const show = (c: CheckResult) => {
    if (text) out(formatCheck(c, o.color));
    return c;
  };
  if (text) {
    out(`p2pai host agent doctor v${o.agentVersion} (read-only: nothing is enrolled, written or changed)`);
    out(`Hardware:     ${describeHardware(o.hardware)}`);
    out(`Backend:      ${o.backend.kind} @ ${o.backend.url}`);
    out(`Orchestrator: ${o.orchestratorUrl}`);
    out("");
  }

  // The two network checks run in parallel; results print in a fixed order.
  const backendP = checkBackend({ backend: o.backend, modelFilter: o.modelFilter, candidates: o.candidates ?? localServerCandidates() });
  const orchestratorP = checkOrchestrator({ url: o.orchestratorUrl, source: o.orchestratorUrlSource });
  const checks: CheckResult[] = [show(checkNodeVersion())];
  const backend = await backendP;
  checks.push(show(backend.result));
  checks.push(show(await orchestratorP));
  checks.push(show(checkEnrollment({ identityFile: o.identityFile, url: o.orchestratorUrl, joinToken: o.joinToken })));
  checks.push(show(await checkAvailabilityNow(o.idlePolicy)));
  checks.push(
    show(
      await checkThroughput({
        backend: o.backend,
        models: backend.models,
        minTps: o.minTps,
        onStart: (m) => text && out(`       benchmarking ${m.id} (a cold model load can take a minute)...`),
      }),
    ),
  );

  const report: DoctorReport = {
    ok: !checks.some((c) => c.status === "fail"),
    agentVersion: o.agentVersion,
    hardware: describeHardware(o.hardware),
    backend: { kind: o.backend.kind, url: o.backend.url },
    orchestrator: o.orchestratorUrl,
    checks,
  };
  if (text) {
    out("");
    out(formatSummary(checks));
  } else {
    out(JSON.stringify(report, null, 2));
  }
  return report;
}
