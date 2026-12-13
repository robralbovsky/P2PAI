// `npm run agent -- doctor`: every check against real local servers (node:http / ws on 127.0.0.1:0),
// fake clocks for the tok/s maths, and proof that the doctor sends nothing to the orchestrator.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { WebSocketServer } from "ws";
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";
import { MockBackend } from "../src/backends/mock";
import { OllamaBackend } from "../src/backends/ollama";
import { OpenAiCompatBackend } from "../src/backends/openai-compat";
import type { Backend, GenerateRequest, GenerateResult } from "../src/backends/types";
import {
  type CheckResult,
  checkBackend,
  checkEnrollment,
  checkNodeVersion,
  checkOrchestrator,
  checkThroughput,
  errorInfo,
  formatCheck,
  formatSummary,
  pickBenchmarkModel,
  runDoctor,
} from "../src/doctor";
import { normalizeOrchestratorUrl } from "../src/url";

// ── helpers ──

type Handler = Parameters<typeof createServer>[1];

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}
const close = (server: { close(cb: () => void): unknown }) => new Promise<void>((r) => server.close(() => r()));

async function httpServer(handler: Handler): Promise<{ url: string; port: number; server: Server }> {
  const server = createServer(handler);
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, port, server };
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const s = createTcpServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await close(s);
  return port;
}

const json = (res: Parameters<NonNullable<Handler>>[1], status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const fixText = (c: CheckResult) => c.fixes.map((f) => `${f.say} ${f.run ?? ""}`).join("\n");

const model = (id: string, sizeBytes: number | null = null): ModelInfo => ({ id, backend: "ollama", sizeBytes, quantization: null, moe: null });

/** Backend that emits scripted deltas while advancing a fake clock, so tok/s is exact. */
function scripted(opts: {
  deltas: string[];
  gapMs: number;
  ttftMs?: number;
  usage?: number;
  clock: { t: number };
  seen?: GenerateRequest[];
}): Backend {
  return {
    kind: "ollama",
    url: "http://127.0.0.1:0",
    listModels: async () => [],
    async generate(req, onDelta): Promise<GenerateResult> {
      opts.seen?.push(req);
      opts.clock.t += opts.ttftMs ?? 500;
      opts.deltas.forEach((d, i) => {
        if (i > 0) opts.clock.t += opts.gapMs;
        onDelta(d);
      });
      return { finishReason: "stop", usage: opts.usage === undefined ? null : { promptTokens: 10, completionTokens: opts.usage } };
    },
  };
}

const NONCE = "ABCD-EFGH";
const goodOutput = (n: number) => ["ABCD", "-", "EFGH", "\n", ...Array.from({ length: n - 4 }, (_, i) => ` ${i + 1}`)];

// ── tests ──

describe("doctor: URLs and errors", () => {
  it("normalizes every orchestrator URL form to the agent endpoint", () => {
    assert.equal(normalizeOrchestratorUrl("https://api.example.com"), "wss://api.example.com/ws/host");
    assert.equal(normalizeOrchestratorUrl("wss://api.example.com/"), "wss://api.example.com/ws/host");
    assert.equal(normalizeOrchestratorUrl("localhost:8787"), "ws://localhost:8787/ws/host");
    assert.equal(normalizeOrchestratorUrl("ws://x:1/custom"), "ws://x:1/custom");
    assert.throws(() => normalizeOrchestratorUrl("ftp://x"));
  });

  it("classifies fetch, dual-stack, timeout and HTTP errors", () => {
    const fetchErr = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" }) });
    assert.deepEqual(errorInfo(fetchErr), { code: "ECONNREFUSED", httpStatus: null, message: "fetch failed: connect ECONNREFUSED 127.0.0.1:11434" });

    const agg = new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" })], "x");
    assert.equal(errorInfo(Object.assign(new TypeError("fetch failed"), { cause: agg })).code, "ECONNREFUSED");

    assert.equal(errorInfo(new DOMException("The operation was aborted due to timeout", "TimeoutError")).code, "ETIMEDOUT");
    assert.equal(errorInfo(new Error("Opening handshake has timed out")).code, "ETIMEDOUT");
    assert.equal(errorInfo(new Error("Unexpected server response: 404")).httpStatus, 404);
    assert.equal(errorInfo(new Error("openai-compat /v1/models HTTP 401: nope")).httpStatus, 401);
    assert.equal(errorInfo("weird").message, "weird");
  });
});

describe("doctor: Node.js version", () => {
  it("needs 22.13 or newer", () => {
    assert.equal(checkNodeVersion("22.13.0").status, "pass");
    assert.equal(checkNodeVersion("24.1.0").status, "pass");
    assert.equal(checkNodeVersion("22.12.9").status, "fail");
    const old = checkNodeVersion("20.11.1");
    assert.equal(old.status, "fail");
    assert.match(fixText(old), /nodejs\.org/);
    assert.ok(old.fixes.some((f) => f.run === "node --version"));
  });
});

describe("doctor: model server", () => {
  let ollama: Awaited<ReturnType<typeof httpServer>>;
  before(async () => {
    ollama = await httpServer((req, res) => {
      if (req.url === "/api/tags") {
        return json(res, 200, {
          models: [
            { name: "llama3.2:3b", size: 2_019_393_189, digest: "a", details: { quantization_level: "Q4_K_M", family: "llama" } },
            { name: "qwen2.5:0.5b", size: 397_821_319, digest: "b", details: { quantization_level: "Q4_K_M", family: "qwen2" } },
            { name: "nomic-embed-text:latest", size: 274_302_450, digest: "c", details: { family: "nomic-bert" } },
          ],
        });
      }
      if (req.url === "/api/show") return json(res, 200, { model_info: {} });
      json(res, 404, {});
    });
  });
  after(() => close(ollama.server));

  it("lists the chat models of a reachable Ollama (embeddings excluded)", async () => {
    const { result, models } = await checkBackend({ backend: new OllamaBackend(ollama.url), modelFilter: null });
    assert.equal(result.status, "pass");
    assert.deepEqual(models.map((m) => m.id), ["llama3.2:3b", "qwen2.5:0.5b"]);
    assert.match(result.summary, /2 model\(s\)/);
    assert.deepEqual(result.details, ["llama3.2:3b (2.0 GB, Q4_K_M)", "qwen2.5:0.5b (0.4 GB, Q4_K_M)"]);
  });

  it("applies --models: serves the subset, warns about typos, fails when nothing matches", async () => {
    const backend = new OllamaBackend(ollama.url);
    const subset = await checkBackend({ backend, modelFilter: ["qwen2.5:0.5b", "llama3.2:8b"] });
    assert.equal(subset.result.status, "warn");
    assert.deepEqual(subset.models.map((m) => m.id), ["qwen2.5:0.5b"]);
    assert.match(fixText(subset.result), /llama3\.2:8b/);
    assert.ok(subset.result.details.some((d) => d.startsWith("llama3.2:3b") && d.includes("excluded by --models")));

    const none = await checkBackend({ backend, modelFilter: ["Llama3.2:3B"] });
    assert.equal(none.result.status, "fail");
    assert.equal(none.models.length, 0);
    assert.match(fixText(none.result), /case-sensitive/);
  });

  it("fails with start instructions per OS when nothing listens, and finds other local servers", async () => {
    const port = await freePort();
    const other = await httpServer((req, res) => (req.url === "/v1/models" ? json(res, 200, { data: [{ id: "Qwen/Qwen2.5-1.5B-Instruct" }] }) : json(res, 404, {})));
    try {
      const dead = new OllamaBackend(`http://127.0.0.1:${port}`);
      const win = await checkBackend({
        backend: dead,
        modelFilter: null,
        platform: "win32",
        candidates: [
          { label: "vLLM", flags: `--backend vllm --backend-url ${other.url}`, backend: new OpenAiCompatBackend(other.url) },
          { label: "nothing", flags: "--backend x", backend: new OpenAiCompatBackend(`http://127.0.0.1:${port}`) },
        ],
      });
      assert.equal(win.result.status, "fail");
      assert.match(win.result.summary, /ECONNREFUSED/);
      // The server that does answer comes first, with a ready-to-run command.
      assert.match(win.result.fixes[0]!.say, /Found vLLM .* Qwen\/Qwen2\.5-1\.5B-Instruct/);
      assert.equal(win.result.fixes[0]!.run, `npm run agent -- doctor --backend vllm --backend-url ${other.url}`);
      assert.equal(win.result.fixes.filter((f) => f.say.startsWith("Found")).length, 1);
      assert.match(fixText(win.result), /Start menu/);
      assert.ok(win.result.fixes.some((f) => f.run === "ollama serve"));
      assert.ok(win.result.fixes.some((f) => f.run === "ollama pull llama3.2:3b"));

      const mac = await checkBackend({ backend: dead, modelFilter: null, platform: "darwin" });
      assert.match(fixText(mac.result), /Ollama app/);
      const linux = await checkBackend({ backend: dead, modelFilter: null, platform: "linux" });
      assert.match(fixText(linux.result), /systemctl start ollama/);

      const compat = await checkBackend({ backend: new OpenAiCompatBackend(`http://localhost:${port}`), modelFilter: null });
      assert.match(fixText(compat.result), /mlx_lm\.server.*vllm serve/);
      assert.match(fixText(compat.result), /127\.0\.0\.1/); // localhost → IPv4 hint
    } finally {
      await close(other.server);
    }
  });

  it("explains auth errors, wrong servers and empty servers", async () => {
    const srv = await httpServer((req, res) => {
      if (req.url === "/v1/models") return json(res, 401, { error: "key" });
      if (req.url === "/api/tags") return json(res, 200, { models: [] });
      res.writeHead(404).end("not found");
    });
    try {
      const auth = await checkBackend({ backend: new OpenAiCompatBackend(srv.url), modelFilter: null });
      assert.equal(auth.result.status, "fail");
      assert.match(auth.result.summary, /HTTP 401/);
      assert.match(fixText(auth.result), /--backend-api-key/);

      const empty = await checkBackend({ backend: new OllamaBackend(srv.url), modelFilter: null });
      assert.equal(empty.result.status, "fail");
      assert.match(empty.result.summary, /no chat models/);
      assert.equal(empty.result.fixes[0]!.run, "ollama pull llama3.2:3b");
    } finally {
      await close(srv.server);
    }
    const wrong = await httpServer((_req, res) => res.writeHead(404).end("<html>"));
    try {
      const r = await checkBackend({ backend: new OllamaBackend(wrong.url), modelFilter: null });
      assert.equal(r.result.status, "fail");
      assert.match(fixText(r.result), /not the ollama API.*:11434.*:8000/);
    } finally {
      await close(wrong.server);
    }
  });

  it("warns that the mock backend is for testing", async () => {
    const { result, models } = await checkBackend({ backend: new MockBackend({ tps: 100, crashTrigger: null }), modelFilter: null });
    assert.equal(result.status, "warn");
    assert.deepEqual(models.map((m) => m.id), ["mock-echo"]);
  });
});

describe("doctor: orchestrator WebSocket", () => {
  it("passes on handshake + pong, sends no frame and closes normally", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      if (req.url === "/ws/host") wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
      else socket.destroy();
    });
    const frames: string[] = [];
    const closed = new Promise<number>((resolve) =>
      wss.on("connection", (ws) => {
        ws.on("message", (m) => frames.push(m.toString()));
        ws.on("close", (code) => resolve(code));
      }),
    );
    const port = await listen(server);
    try {
      const r = await checkOrchestrator({ url: `ws://127.0.0.1:${port}/ws/host`, source: "flag" });
      assert.equal(r.status, "pass", r.summary);
      assert.match(r.summary, /^WebSocket handshake \d+ ms, ping round trip \d+ ms$/);
      assert.equal(typeof r.data?.rttMs, "number");
      assert.equal(await closed, 1000);
      assert.deepEqual(frames, [], "the doctor must not send hello (that would enroll or mark the node online)");

      const dflt = await checkOrchestrator({ url: `ws://127.0.0.1:${port}/ws/host`, source: "default" });
      assert.equal(dflt.status, "warn");
      assert.match(fixText(dflt), /--orchestrator/);

      // Same server reached with a wrong path: the orchestrator destroys the socket.
      const wrongPath = await checkOrchestrator({ url: `ws://127.0.0.1:${port}/v1`, source: "flag" });
      assert.equal(wrongPath.status, "fail");
      assert.match(fixText(wrongPath), /cut the connection.*\n?.*Host dashboard/s);
    } finally {
      for (const c of wss.clients) c.terminate();
      await close(server);
    }
  });

  it("explains refused connections, with the dashboard URL as the way out", async () => {
    const port = await freePort();
    const r = await checkOrchestrator({ url: `ws://localhost:${port}/ws/host`, source: "default" });
    assert.equal(r.status, "fail");
    assert.match(r.summary, /ECONNREFUSED/);
    assert.match(fixText(r), /no --orchestrator was given/);
    assert.ok(r.fixes.some((f) => f.run === "npm run agent -- doctor --orchestrator wss://<orchestrator host from the dashboard>"));
  });

  it("maps HTTP answers to the upgrade: 503/530 = server side, 404 = wrong URL", async () => {
    for (const [status, expect] of [
      [503, /down or restarting/],
      [530, /down or restarting/],
      [404, /not the agent endpoint/],
      [403, /proxy or access policy/],
    ] as const) {
      const srv = await httpServer((_req, res) => res.writeHead(status).end());
      srv.server.on("upgrade", (_req, socket) => socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
      try {
        const r = await checkOrchestrator({ url: `ws://127.0.0.1:${srv.port}/ws/host`, source: "flag" });
        assert.equal(r.status, "fail");
        assert.match(r.summary, new RegExp(`HTTP ${status}`));
        assert.match(fixText(r), expect);
      } finally {
        await close(srv.server);
      }
    }
  });

  it("times out on a server that never answers, and mentions a configured proxy", async () => {
    const sockets: import("node:net").Socket[] = [];
    const silent = createTcpServer((s) => sockets.push(s)); // accepts TCP, never replies
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const port = (silent.address() as AddressInfo).port;
    try {
      const started = Date.now();
      const r = await checkOrchestrator({ url: `ws://127.0.0.1:${port}/ws/host`, source: "flag", timeoutMs: 300, env: { HTTPS_PROXY: "http://proxy:3128" } });
      assert.ok(Date.now() - started < 3_000);
      assert.equal(r.status, "fail");
      assert.match(r.summary, /ETIMEDOUT/);
      assert.match(fixText(r), /firewall, VPN/);
      assert.match(fixText(r), /\/health in a browser/);
      assert.match(fixText(r), /does not use it/);
    } finally {
      for (const s of sockets) s.destroy();
      await close(silent);
    }
  });

  it("reports a restart when the orchestrator closes with 1012", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws/host" });
    await new Promise<void>((r) => wss.once("listening", r));
    wss.on("connection", (ws) => ws.close(1012, "restarting"));
    try {
      const r = await checkOrchestrator({ url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/host`, source: "flag" });
      assert.equal(r.status, "fail");
      assert.match(r.summary, /code 1012/);
      assert.match(fixText(r), /restarting/);
    } finally {
      await close(wss);
    }
  });
});

describe("doctor: enrollment (reads the identity file, never writes it)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "p2pai-doctor-"));
  const file = path.join(dir, "identity.json");
  const url = "wss://api.example.com/ws/host";
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("warns without identity or token, and creates no file", () => {
    const r = checkEnrollment({ identityFile: file, url, joinToken: null });
    assert.equal(r.status, "warn");
    assert.equal(r.fixes.at(-1)!.run, "npm run agent -- --orchestrator wss://api.example.com --join-token <your join token>");
    assert.equal(existsSync(file), false);
  });

  it("accepts a well-formed join token and rejects an API key", () => {
    assert.equal(checkEnrollment({ identityFile: file, url, joinToken: `jt-p2p-${"a".repeat(43)}` }).status, "pass");
    const wrong = checkEnrollment({ identityFile: file, url, joinToken: `sk-p2p-${"a".repeat(43)}` });
    assert.equal(wrong.status, "fail");
    assert.match(fixText(wrong), /API keys/);
  });

  it("finds the saved identity for this URL and points out identities for other URLs", () => {
    const contents = JSON.stringify({ [url]: { nodeId: "node_123", nodeSecret: "s" }, "ws://localhost:8787/ws/host": { nodeId: "node_dev", nodeSecret: "t" } });
    writeFileSync(file, contents);
    const r = checkEnrollment({ identityFile: file, url, joinToken: null });
    assert.equal(r.status, "pass");
    assert.match(r.summary, /node_123/);
    assert.ok(!JSON.stringify(r).includes('"s"'), "the node secret never appears in the report");

    const other = checkEnrollment({ identityFile: file, url: "wss://other.example.com/ws/host", joinToken: null });
    assert.equal(other.status, "warn");
    assert.match(other.details.join(), /api\.example\.com.*localhost:8787/);
    assert.equal(readFileSync(file, "utf8"), contents);
  });
});

describe("doctor: Ollama :cloud proxies", () => {
  const tagsServer = (models: unknown[]) =>
    httpServer((req, res) => {
      if (req.url === "/api/tags") return json(res, 200, { models });
      if (req.url === "/api/show") return json(res, 200, { model_info: {} });
      json(res, 404, {});
    });
  const cloud = [
    { name: "gpt-oss:120b-cloud", size: 384, remote_model: "gpt-oss:120b", remote_host: "https://ollama.com:443" },
    { name: "glm-4.6:cloud", size: 0 },
  ];

  it("explains that :cloud tags run on ollama.com when they are the only models", async () => {
    const srv = await tagsServer(cloud);
    try {
      const { result, models } = await checkBackend({ backend: new OllamaBackend(srv.url), modelFilter: null });
      assert.equal(result.status, "fail");
      assert.deepEqual(models, []);
      assert.match(result.summary, /only has :cloud models.*ollama\.com/);
      assert.match(fixText(result), /run remotely on ollama\.com/);
      assert.ok(result.fixes.some((f) => f.run === "ollama pull llama3.2:3b"));
      assert.deepEqual(result.data?.hiddenCloud, ["gpt-oss:120b-cloud", "glm-4.6:cloud"]);
      assert.match(result.details.join("\n"), /gpt-oss:120b-cloud .*cloud proxy/);
    } finally {
      await close(srv.server);
    }
  });

  it("serves local models only, and fails a :cloud tag named in --models", async () => {
    const srv = await tagsServer([...cloud, { name: "llama3.2:3b", size: 2_019_393_189 }]);
    try {
      const def = await checkBackend({ backend: new OllamaBackend(srv.url), modelFilter: null });
      assert.equal(def.result.status, "pass", def.result.summary);
      assert.deepEqual(def.models.map((m) => m.id), ["llama3.2:3b"]);

      const opted = await checkBackend({ backend: new OllamaBackend(srv.url), modelFilter: ["llama3.2:3b", "GLM-4.6:Cloud"] });
      assert.equal(opted.result.status, "fail");
      assert.deepEqual(opted.models, [], "nothing is benchmarked");
      assert.match(opted.result.summary, /--models lists :cloud .*GLM-4.6:Cloud.*VRAMGrid only hosts local GPU models/);
      assert.match(fixText(opted.result), /Remove them from --models/);
      assert.deepEqual(opted.result.data?.rejectedCloud, ["GLM-4.6:Cloud"]);
    } finally {
      await close(srv.server);
    }
  });

  it("benchmarks the smallest model with real weights", () => {
    assert.equal(pickBenchmarkModel([model("big", 9e9), model("proxy", 0), model("small", 2e9), model("unknown")])!.id, "small");
    // Only size-less models (an openai-compat server that reports no sizes): still pick one rather than skip.
    assert.equal(pickBenchmarkModel([model("proxy", 0)])!.id, "proxy");
    assert.equal(pickBenchmarkModel([]), undefined);
  });
});

describe("doctor: throughput benchmark", () => {
  it("measures decode tok/s like the orchestrator: (tokens - 1) / (last - first), TTFT excluded", async () => {
    const clock = { t: 0 };
    const seen: GenerateRequest[] = [];
    const backend = scripted({ deltas: goodOutput(20), gapMs: 100, ttftMs: 7_000, clock, seen });
    const r = await checkThroughput({ backend, models: [model("big", 9e9), model("small", 2e9), model("unknown")], nonce: NONCE, now: () => clock.t });
    assert.equal(r.status, "pass", r.summary);
    assert.equal(r.data?.tps, 19 / 1.9);
    assert.equal(r.summary, "small: 10.0 tok/s (minimum 3), 20 tokens, first token 7000 ms");
    assert.match(r.details.join(), /cold model load/);
    // Smallest model with real weights (unknown/0 size skipped, so no :cloud proxy); tiny and deterministic.
    assert.equal(seen[0]!.model, "small");
    assert.equal(seen[0]!.params.temperature, 0);
    assert.ok(seen[0]!.params.max_tokens! <= 32);
    assert.match(seen[0]!.messages.at(-1)!.content, /ABCD-EFGH/);
  });

  it("prefers the backend's token count over delta count", async () => {
    const clock = { t: 0 };
    const r = await checkThroughput({ backend: scripted({ deltas: goodOutput(10), gapMs: 100, usage: 19, clock }), models: [model("m")], nonce: NONCE, now: () => clock.t });
    assert.equal(r.data?.tps, 18 / 0.9);
  });

  it("fails below the minimum and says how to speed up", async () => {
    const clock = { t: 0 };
    const r = await checkThroughput({ backend: scripted({ deltas: goodOutput(12), gapMs: 500, clock }), models: [model("slow")], nonce: NONCE, now: () => clock.t });
    assert.equal(r.status, "fail");
    assert.equal(r.summary, "slow: 2.0 tok/s (minimum 3), 12 tokens, first token 500 ms");
    assert.ok(r.fixes.some((f) => f.run === "ollama ps"));

    const custom = await checkThroughput({ backend: scripted({ deltas: goodOutput(12), gapMs: 500, clock }), models: [model("slow")], nonce: NONCE, now: () => clock.t, minTps: 1.5 });
    assert.equal(custom.status, "pass");
  });

  it("fails a model that does not echo the code (the verifier would too)", async () => {
    const clock = { t: 0 };
    const deltas = Array.from({ length: 20 }, (_, i) => ` word${i}`);
    const r = await checkThroughput({ backend: scripted({ deltas, gapMs: 50, clock }), models: [model("base")], nonce: NONCE, now: () => clock.t });
    assert.equal(r.status, "fail");
    assert.match(r.summary, /did not follow the verification prompt/);
    assert.match(fixText(r), /instruction-tuned/);
  });

  it("warns when too few tokens come back to measure", async () => {
    const clock = { t: 0 };
    const r = await checkThroughput({ backend: scripted({ deltas: ["ABCD-EFGH"], gapMs: 50, clock }), models: [model("terse")], nonce: NONCE, now: () => clock.t });
    assert.equal(r.status, "warn");
    assert.equal(r.data?.tps, null);
  });

  it("times out a model that never starts, and a stream that stalls", async () => {
    const hang: Backend = {
      kind: "ollama",
      url: "x",
      listModels: async () => [],
      generate: (_req, onDelta, signal) =>
        new Promise((_, reject) => {
          if ((hang as { stallAfterOne?: boolean }).stallAfterOne) onDelta("ABCD");
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };
    const first = await checkThroughput({ backend: hang, models: [model("huge")], firstTokenTimeoutMs: 30 });
    assert.equal(first.status, "fail");
    assert.match(first.summary, /no output within/);
    assert.ok(first.fixes.some((f) => f.run === "ollama run huge hello"));

    (hang as { stallAfterOne?: boolean }).stallAfterOne = true;
    const stall = await checkThroughput({ backend: hang, models: [model("huge")], stallTimeoutMs: 30 });
    assert.equal(stall.status, "fail");
    assert.match(stall.summary, /stalled/);
  });

  it("reports backend errors and skips when there is no model", async () => {
    const broken: Backend = { kind: "openai-compat", url: "x", listModels: async () => [], generate: async () => Promise.reject(new Error("CUDA out of memory")) };
    const r = await checkThroughput({ backend: broken, models: [model("m")] });
    assert.equal(r.status, "fail");
    assert.match(r.summary, /CUDA out of memory/);
    assert.equal((await checkThroughput({ backend: broken, models: [] })).status, "skip");
  });

  it("runs end to end on the real mock backend", async () => {
    const r = await checkThroughput({ backend: new MockBackend({ tps: 400, crashTrigger: null }), models: [model("mock-echo")] });
    assert.equal(r.status, "pass", r.summary);
    assert.ok((r.data?.tps as number) > 3);
    assert.equal(r.data?.nonceEchoed, true);
  });
});

describe("doctor: output", () => {
  const fail: CheckResult = {
    id: "backend",
    title: "Model server",
    status: "fail",
    summary: "cannot reach ollama",
    details: ["detail line"],
    fixes: [{ say: "Start it:", run: "ollama serve" }, { say: "Or this." }],
  };

  it("is plain ASCII with each command alone on its line (pastes into any shell)", () => {
    const s = formatCheck(fail);
    assert.equal(
      s,
      ["[FAIL] Model server  cannot reach ollama", "         detail line", "       How to fix:", "       - Start it:", "           ollama serve", "       - Or this."].join("\n"),
    );
    assert.match(s, /^[\x20-\x7e\n]*$/);
    assert.match(formatCheck(fail, true), /^\x1b\[31m\[FAIL\]\x1b\[0m/);
    assert.doesNotMatch(formatCheck({ ...fail, status: "pass" }), /How to fix/);
  });

  it("summarizes failures and warnings", () => {
    const pass: CheckResult = { ...fail, status: "pass" };
    assert.match(formatSummary([pass, pass]), /^All checks passed\. Ready to host/);
    assert.match(formatSummary([pass, { ...fail, status: "warn" }]), /^No failures, 1 warning\(s\)\. Ready/);
    assert.match(formatSummary([fail, { ...fail, status: "warn" }]), /^1 check\(s\) failed, 1 warning\(s\)\./);
  });

  it("runDoctor: all six checks, text and JSON, ok when nothing fails", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws/host" });
    await new Promise<void>((r) => wss.once("listening", r));
    const dir = mkdtempSync(path.join(os.tmpdir(), "p2pai-doctor-"));
    const hardware: HardwareInfo = { platform: "linux", arch: "x64", cpuModel: "Test CPU", cpuCores: 4, totalMemBytes: 8 * 1024 ** 3, chip: null, gpuCores: null, gpus: [] };
    const common = {
      agentVersion: "0.0.0",
      hardware,
      backend: new MockBackend({ tps: 400, crashTrigger: null }),
      modelFilter: null,
      orchestratorUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/host`,
      orchestratorUrlSource: "flag" as const,
      joinToken: `jt-p2p-${"b".repeat(43)}`,
      identityFile: path.join(dir, "identity.json"),
      idlePolicy: { requireIdleMinutes: 0, allowBattery: true },
      candidates: [],
    };
    try {
      const lines: string[] = [];
      const report = await runDoctor({ ...common, out: (l) => lines.push(l) });
      assert.equal(report.ok, true);
      assert.deepEqual(report.checks.map((c) => c.id), ["node", "backend", "orchestrator", "enrollment", "availability", "throughput"]);
      const text = lines.join("\n");
      assert.match(text, /read-only/);
      assert.match(text, /\[PASS\] Throughput +mock-echo: \d+\.\d tok\/s/);
      assert.match(text, /Ready to host/);
      assert.equal(existsSync(common.identityFile), false);

      const jsonLines: string[] = [];
      const jr = await runDoctor({ ...common, json: true, out: (l) => jsonLines.push(l) });
      assert.equal(jsonLines.length, 1);
      const parsed = JSON.parse(jsonLines[0]!) as typeof jr;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.checks.find((c) => c.id === "throughput")?.status, "pass");
    } finally {
      await close(wss);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runDoctor: Ollama with no models pulled skips the speed test cleanly (no request, no throw)", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws/host" });
    await new Promise<void>((r) => wss.once("listening", r));
    const requests: string[] = [];
    let tags: { models: unknown[] } = { models: [] };
    const ollama = await httpServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === "/api/tags") return json(res, 200, tags);
      if (req.url === "/api/show") return json(res, 200, { model_info: {} });
      json(res, 500, { error: "the doctor must not run inference without a model" });
    });
    const dir = mkdtempSync(path.join(os.tmpdir(), "p2pai-doctor-"));
    const common = {
      agentVersion: "0.0.0",
      hardware: { platform: "linux", arch: "x64", cpuModel: "Test CPU", cpuCores: 4, totalMemBytes: 8 * 1024 ** 3, chip: null, gpuCores: null, gpus: [] } as HardwareInfo,
      backend: new OllamaBackend(ollama.url),
      orchestratorUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/host`,
      orchestratorUrlSource: "flag" as const,
      joinToken: `jt-p2p-${"b".repeat(43)}`,
      identityFile: path.join(dir, "identity.json"),
      idlePolicy: { requireIdleMinutes: 0, allowBattery: true },
      candidates: [],
    };
    const assertSkipped = (report: Awaited<ReturnType<typeof runDoctor>>, backendSummary: RegExp) => {
      const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
      assert.equal(report.ok, false);
      assert.equal(byId.backend!.status, "fail");
      assert.match(byId.backend!.summary, backendSummary);
      assert.equal(byId.throughput!.status, "skip");
      assert.match(byId.throughput!.summary, /no model to benchmark/);
      assert.equal(byId.orchestrator!.status, "pass", "other checks still run");
      assert.ok(!requests.some((r) => r.includes("/api/chat")), "no inference request without a model");
    };
    try {
      // Text mode: the "benchmarking ..." progress line never appears, and the fix says what to pull.
      const lines: string[] = [];
      const report = await runDoctor({ ...common, modelFilter: null, out: (l) => lines.push(l) });
      assertSkipped(report, /has no chat models/);
      const text = lines.join("\n");
      assert.doesNotMatch(text, /benchmarking/);
      assert.match(text, /\[SKIP\] Throughput +skipped: no model to benchmark/);
      assert.match(text, /^ {11}ollama pull llama3\.2:3b$/m);

      // JSON mode: still exactly one parseable report.
      const jsonLines: string[] = [];
      assertSkipped(await runDoctor({ ...common, modelFilter: null, json: true, out: (l) => jsonLines.push(l) }), /has no chat models/);
      assert.equal(JSON.parse(jsonLines.join("\n")).checks.at(-1).status, "skip");

      // Models exist but --models excludes all of them: same clean skip.
      tags = { models: [{ name: "llama3.2:3b", size: 2e9, digest: "a", details: { family: "llama" } }] };
      assertSkipped(await runDoctor({ ...common, modelFilter: ["not-pulled:7b"], out: () => {} }), /none of the --models/);
    } finally {
      await close(wss);
      await close(ollama.server);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
