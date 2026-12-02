// Tool calling on the host side: what each backend sends its model server, how it turns the server's tool calls into
// wire deltas, the --tools policy, the mock's tool trigger, and the agent never sending tool calls a job didn't ask for.
import assert from "node:assert/strict";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { WebSocketServer } from "ws";
import { AgentFrame, type HardwareInfo, HOST_WS_PATH, type InferFrame, type ModelInfo, parseFrame, type ToolCallDelta, type WireTool } from "@p2pai/shared";
import { HostAgent } from "../src/agent";
import { MockBackend } from "../src/backends/mock";
import { OllamaBackend, ollamaTools, toOllamaMessages } from "../src/backends/ollama";
import { OpenAiCompatBackend, ToolDeltaMapper, toOpenAiMessages } from "../src/backends/openai-compat";
import { type Backend, applyToolPolicy, type GenerateRequest } from "../src/backends/types";
import { saveIdentity } from "../src/identity";

const TOOLS: WireTool[] = [
  { type: "function", function: { name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } } },
  { type: "function", function: { name: "get_time" } },
];
const HISTORY: GenerateRequest["messages"] = [
  { role: "user", content: "weather?" },
  { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
  { role: "tool", content: "18 C", tool_call_id: "call_1", name: "get_weather" },
];

/** Run a backend and collect what it streams. */
async function collect(backend: Backend, req: Partial<GenerateRequest>) {
  let text = "";
  const deltas: ToolCallDelta[] = [];
  const result = await backend.generate(
    { model: "m", messages: [{ role: "user", content: "hi" }], params: {}, continuation: null, ...req },
    (t, calls) => {
      text += t;
      deltas.push(...(calls ?? []));
    },
    new AbortController().signal,
  );
  return { text, deltas, result };
}

/** A local model server stub: records each JSON body and answers with `lines` (NDJSON or SSE). */
async function stubServer(answer: (req: IncomingMessage, body: any) => { type: string; lines: string[] }) {
  const bodies: any[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      bodies.push(body);
      const a = answer(req, body);
      res.writeHead(200, { "Content-Type": a.type });
      res.end(a.lines.join("\n") + "\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("--tools policy", () => {
  const models = (tools: boolean | null): ModelInfo[] => [{ id: "m", backend: "ollama", sizeBytes: 1, quantization: null, moe: null, tools }];
  it("auto offers only what the backend knows supports tools; on adds the unknown; off offers none", () => {
    assert.deepEqual([true, false, null].map((t) => applyToolPolicy(models(t), "auto")[0]!.tools), [true, false, false]);
    assert.deepEqual([true, false, null].map((t) => applyToolPolicy(models(t), "on")[0]!.tools), [true, false, true]);
    assert.deepEqual([true, false, null].map((t) => applyToolPolicy(models(t), "off")[0]!.tools), [false, false, false]);
  });
});

describe("mock backend: tool trigger", () => {
  const mock = new MockBackend({ tps: 2000, crashTrigger: null, toolTrigger: "TOOL_ME" });

  it("calls the first two tools, name first, arguments in pieces", async () => {
    const { text, deltas, result } = await collect(mock, { messages: [{ role: "user", content: "TOOL_ME now" }], tools: TOOLS });
    assert.equal(text, "");
    assert.deepEqual(deltas.filter((d) => d.name).map((d) => [d.index, d.name]), [[0, "get_weather"], [1, "get_time"]]);
    const args = (i: number) => deltas.filter((d) => d.index === i).map((d) => d.arguments ?? "").join("");
    assert.deepEqual([JSON.parse(args(0)), JSON.parse(args(1))], [{ text: "TOOL_ME now", n: 0 }, { text: "TOOL_ME now", n: 1 }]);
    assert.equal(result.usage?.completionTokens, deltas.length);
  });

  it("honours a named tool_choice and none, and answers a tool result in text", async () => {
    const named = await collect(mock, { messages: [{ role: "user", content: "TOOL_ME" }], tools: TOOLS, toolChoice: { type: "function", function: { name: "get_time" } } });
    assert.deepEqual(named.deltas.filter((d) => d.name).map((d) => d.name), ["get_time"]);
    const none = await collect(mock, { messages: [{ role: "user", content: "TOOL_ME" }], tools: TOOLS, toolChoice: "none" });
    assert.deepEqual([none.text, none.deltas.length], ["Echo: TOOL_ME", 0]);
    const answered = await collect(mock, { messages: [{ role: "user", content: "TOOL_ME" }, ...HISTORY.slice(1)], tools: TOOLS });
    assert.deepEqual([answered.text, answered.deltas.length], ["Tool get_weather said: 18 C", 0]);
  });
});

describe("ollama: tool calling", () => {
  it("sends tool calls with object arguments and tool results with tool_name", () => {
    assert.deepEqual(toOllamaMessages(HISTORY), [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "", tool_calls: [{ function: { name: "get_weather", arguments: { city: "Paris" } } }] },
      { role: "tool", content: "18 C", tool_name: "get_weather" },
    ]);
  });

  it("maps tool_choice onto the tools it sends: none sends none, a named one only that tool", () => {
    assert.equal(ollamaTools({ tools: TOOLS, toolChoice: "none" }), undefined);
    assert.equal(ollamaTools({}), undefined);
    assert.deepEqual(ollamaTools({ tools: TOOLS, toolChoice: { type: "function", function: { name: "get_time" } } }), [
      { type: "function", function: { name: "get_time", parameters: { type: "object", properties: {} } } },
    ]);
    assert.equal(ollamaTools({ tools: TOOLS, toolChoice: "required" })?.length, 2);
  });

  it("streams Ollama's whole tool calls as deltas, numbered across lines", async () => {
    const srv = await stubServer(() => ({
      type: "application/x-ndjson",
      lines: [
        JSON.stringify({ message: { role: "assistant", content: "Let me check." } }),
        JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_weather", arguments: { city: "Paris" } } }] } }),
        JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_time", arguments: {} } }] } }),
        JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 40, eval_count: 30 }),
      ],
    }));
    try {
      const { text, deltas, result } = await collect(new OllamaBackend(srv.url), { messages: HISTORY, tools: TOOLS });
      assert.equal(text, "Let me check.");
      assert.deepEqual(deltas, [
        { index: 0, name: "get_weather", arguments: '{"city":"Paris"}' },
        { index: 1, name: "get_time", arguments: "{}" },
      ]);
      assert.deepEqual(result, { finishReason: "stop", usage: { promptTokens: 40, completionTokens: 30 } });
      assert.equal(srv.bodies[0].tools.length, 2);
      assert.equal(srv.bodies[0].messages[2].tool_name, "get_weather");
      // Without tools in the job, a stray tool call is not passed on and no tools are sent.
      const plain = await collect(new OllamaBackend(srv.url), {});
      assert.deepEqual([plain.deltas, srv.bodies[1].tools], [[], undefined]);
    } finally {
      await srv.close();
    }
  });

  it("reads tool support from /api/show capabilities (unknown on Ollama versions that don't list them)", async () => {
    const caps: Record<string, unknown> = { "qwen3:4b": ["completion", "tools"], "gemma2:2b": ["completion"], "old:1b": undefined };
    const srv = await stubServer((req, body) => ({
      type: "application/json",
      lines: [JSON.stringify(req.url === "/api/show" ? { model_info: {}, capabilities: caps[body.model] } : { models: Object.keys(caps).map((name) => ({ name, size: 1e9, digest: name })) })],
    }));
    try {
      const models = await new OllamaBackend(srv.url).listModels();
      assert.deepEqual(models.map((m) => [m.id, m.tools]), [["qwen3:4b", true], ["gemma2:2b", false], ["old:1b", null]]);
    } finally {
      await srv.close();
    }
  });
});

describe("openai-compat: tool calling", () => {
  it("sends OpenAI-shaped messages (no extra fields) and the tool parameters", async () => {
    assert.deepEqual(toOpenAiMessages(HISTORY)[2], { role: "tool", content: "18 C", tool_call_id: "call_1" });
    const srv = await stubServer(() => ({
      type: "text/event-stream",
      lines: [
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "srv_a", type: "function", function: { name: "get_weather", arguments: "" } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 9 } })}`,
        "data: [DONE]",
      ],
    }));
    try {
      const { deltas, result } = await collect(new OpenAiCompatBackend(srv.url), { messages: HISTORY, tools: TOOLS, toolChoice: "required", parallelToolCalls: false });
      assert.deepEqual(deltas, [
        { index: 0, name: "get_weather" },
        { index: 0, arguments: '{"city":' },
        { index: 0, arguments: '"Paris"}' },
      ]);
      assert.equal(result.finishReason, "stop", "tool_calls travels as stop; the orchestrator reports tool_calls");
      const body = srv.bodies[0];
      assert.deepEqual([body.tools.length, body.tool_choice, body.parallel_tool_calls], [2, "required", false]);
      assert.deepEqual(body.messages[1].tool_calls, HISTORY[1]!.tool_calls);
      const plain = await collect(new OpenAiCompatBackend(srv.url), {});
      assert.deepEqual([plain.deltas, "tools" in srv.bodies[1], "tool_choice" in srv.bodies[1]], [[], false, false]);
    } finally {
      await srv.close();
    }
  });

  it("numbers calls by first appearance and holds arguments until the name arrives", () => {
    const m = new ToolDeltaMapper();
    assert.deepEqual(m.map([{ index: 3, function: { arguments: '{"a"' } }]), []);
    assert.deepEqual(m.map([{ index: 3, function: { name: "f", arguments: ":1}" } }, { index: 7, function: { name: "g" } }]), [
      { index: 0, name: "f", arguments: '{"a":1}' },
      { index: 1, name: "g" },
    ]);
    assert.deepEqual(m.map([{ index: 7, function: { arguments: "{}" } }]), [{ index: 1, arguments: "{}" }]);
  });
});

describe("agent: tool-call frames", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "p2pai-tools-test-"));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const hardware: HardwareInfo = { platform: "linux", arch: "x64", cpuModel: "Test CPU", cpuCores: 4, totalMemBytes: 8 * 1024 ** 3, chip: null, gpuCores: null, gpus: [] };

  it("advertises tool support and sends tool-call deltas only for jobs that offered tools", async () => {
    // A backend that always emits a tool call, even when the job had no tools.
    const backend: Backend = {
      kind: "mock",
      url: "test://",
      listModels: async () => [{ id: "m", backend: "mock", sizeBytes: null, quantization: null, moe: null, tools: true }],
      generate: async (_req, onDelta) => {
        onDelta("hi");
        onDelta("", [{ index: 0, name: "get_time", arguments: "{}" }]);
        return { finishReason: "stop", usage: null };
      },
    };
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: HOST_WS_PATH });
    await new Promise((r) => wss.once("listening", r));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}${HOST_WS_PATH}`;
    const frames: any[] = [];
    let helloModels: ModelInfo[] = [];
    const job = (requestId: string, tools?: WireTool[]): InferFrame => ({ type: "infer", requestId, model: "m", messages: [{ role: "user", content: "x" }], params: {}, continuation: null, ...(tools ? { tools } : {}) });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const frame = parseFrame(AgentFrame, raw.toString());
        if (!frame) return;
        frames.push(frame);
        if (frame.type !== "hello") return;
        helloModels = frame.models;
        ws.send(JSON.stringify({ type: "welcome", nodeId: "node_t", nodeSecret: null, heartbeatIntervalMs: 60_000 }));
        ws.send(JSON.stringify(job("with-tools", TOOLS)));
        setTimeout(() => ws.send(JSON.stringify(job("plain"))), 50);
      });
    });
    const identityFile = path.join(tmp, "id.json");
    saveIdentity(identityFile, url, { nodeId: "node_t", nodeSecret: "s" });
    const agent = new HostAgent({ url, joinToken: null, name: "t", backend, modelFilter: null, maxConcurrency: 1, idlePolicy: { requireIdleMinutes: 0, allowBattery: true }, identityFile, hardware });
    try {
      await agent.start();
      const deadline = Date.now() + 10_000;
      while (frames.filter((f) => f.type === "done").length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(helloModels.map((m) => m.tools), [true]);
      const chunks = (id: string) => frames.filter((f) => f.type === "chunk" && f.requestId === id);
      assert.deepEqual(chunks("with-tools").map((f) => [f.content, f.toolCalls ?? null]), [["hi", null], ["", [{ index: 0, name: "get_time", arguments: "{}" }]]]);
      assert.deepEqual(chunks("plain").map((f) => [f.content, f.toolCalls ?? null]), [["hi", null]], "no tool calls on a job without tools");
    } finally {
      await agent.stop(0);
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
