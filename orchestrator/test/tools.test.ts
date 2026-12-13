// Tool calling inside the orchestrator: assembling host deltas into OpenAI calls, what usage a host may claim for
// them, which nodes may receive a tool request, and how the API validates and formats them (stub dispatcher).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { WebSocket } from "ws";
import type { ModelInfo, WireMessage, WireTool } from "@p2pai/shared";
import { MAX_TOOLS_JSON_BYTES } from "@p2pai/shared/limits";
import type { ApiKeyRecord, Store } from "../src/db/store";
import type { CompletionRequest, CompletionResult, CompletionSink, Dispatcher } from "../src/inference/dispatcher";
import { ToolCallAssembler } from "../src/inference/tool-calls";
import { Registry } from "../src/nodes/registry";
import { NodeSession } from "../src/nodes/session";
import { HttpError } from "../src/api/http-util";
import { TOOL_CALL_OVERHEAD_TOKENS, completionTokenCap, creditUsage, promptTokenCap } from "../src/util/tokens";

process.env.P2P_SKIP_DOTENV = "1";
const { config } = await import("../src/config");
const { OpenAiApi, parseChatBody } = await import("../src/api/openai");
const { createHttpServer } = await import("../src/api/server");

const TOOLS: WireTool[] = [
  { type: "function", function: { name: "get_weather", description: "Weather in a city", parameters: { type: "object", properties: { city: { type: "string" } } } } },
];

describe("ToolCallAssembler", () => {
  it("mints a call id per call and forwards argument pieces in OpenAI's stream shape", () => {
    const a = new ToolCallAssembler(true);
    const first = a.add({ index: 0, name: "f" });
    assert.ok("send" in first && first.send);
    assert.match(first.send.id!, /^call_[0-9a-f]{24}$/);
    assert.deepEqual({ ...first.send, id: "x" }, { index: 0, id: "x", type: "function", function: { name: "f", arguments: "" } });
    assert.deepEqual(a.add({ index: 0, arguments: '{"a":' }), { send: { index: 0, function: { arguments: '{"a":' } } });
    assert.deepEqual(a.add({ index: 0, name: "f", arguments: "1}" }), { send: { index: 0, function: { arguments: "1}" } } }, "repeating the same name is fine");
    assert.deepEqual(a.add({ index: 0 }), { send: null }, "nothing to send");
    const second = a.add({ index: 1, name: "g", arguments: "{}" });
    assert.ok("send" in second && second.send?.id && second.send.id !== first.send.id);
    assert.deepEqual(a.calls.map((c) => [c.name, c.arguments]), [["f", '{"a":1}'], ["g", "{}"]]);
  });

  it("fails a host that skips an index, starts a call without a name, or renames one", () => {
    assert.ok("error" in new ToolCallAssembler(true).add({ index: 1, name: "f" }));
    assert.ok("error" in new ToolCallAssembler(true).add({ index: 0, arguments: "{}" }));
    const a = new ToolCallAssembler(true);
    a.add({ index: 0, name: "f" });
    assert.ok("error" in a.add({ index: 0, name: "g" }));
  });

  it("drops every call after the first when parallel calls are off", () => {
    const a = new ToolCallAssembler(false);
    a.add({ index: 0, name: "f", arguments: "{}" });
    assert.deepEqual(a.add({ index: 1, name: "g" }), { send: null });
    assert.deepEqual(a.add({ index: 1, arguments: "{}" }), { send: null });
    assert.ok("error" in a.add({ index: 3, name: "h" }), "still checks the order");
    assert.deepEqual(a.calls.map((c) => c.name), ["f"]);
  });
});

describe("usage crediting with tools", () => {
  const messages: WireMessage[] = [{ role: "user", content: "hi" }];
  it("bounds completion tokens by the tool calls delivered (name + arguments + template wrapper)", () => {
    const toolCalls = [{ name: "get_weather", arguments: '{"city":"Paris"}' }];
    assert.equal(completionTokenCap("ok", toolCalls), 2 + 11 + 16 + TOOL_CALL_OVERHEAD_TOKENS);
    const r = creditUsage({ reported: { promptTokens: 5, completionTokens: 9999 }, messages, continuation: null, deliveredText: "", chunkCount: 1, toolCalls });
    assert.equal(r.credited.completionTokens, 11 + 16 + TOOL_CALL_OVERHEAD_TOKENS);
  });

  it("lets the prompt include the tool definitions and the calls and results in the history", () => {
    const plain = promptTokenCap(messages, null);
    const withTools = promptTokenCap(messages, null, TOOLS);
    assert.ok(withTools >= plain + Buffer.byteLength(JSON.stringify(TOOLS)), "tool schemas are prompt input");
    const history: WireMessage[] = [
      ...messages,
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
      { role: "tool", content: "18 C", tool_call_id: "call_1", name: "get_weather" },
    ];
    assert.ok(promptTokenCap(history, null) > plain + 2 * 16 + "call_1".length * 2 + 11 + 16 + 4);
    const r = creditUsage({ reported: { promptTokens: withTools, completionTokens: 1 }, messages, continuation: null, deliveredText: "x", chunkCount: 1, tools: TOOLS });
    assert.equal(r.credited.promptTokens, withTools, "a host that reads the tools is paid for them");
  });
});

describe("routing tool requests", () => {
  const ws = { readyState: 1, OPEN: 1, send() {}, close() {}, terminate() {}, ping() {} } as unknown as WebSocket;
  const hardware = { platform: "linux", arch: "x64", cpuModel: "cpu", chip: null, cpuCores: 4, gpuCores: null, totalMemBytes: 8e9, gpus: [] };
  const node = (id: string, tools: boolean | undefined, tps: number) => {
    const m: ModelInfo = { id: "m", backend: "ollama", sizeBytes: 1e9, quantization: null, moe: false, ...(tools === undefined ? {} : { tools }) };
    const s = new NodeSession(id, ws, id, hardware, [m], 1, { available: true, reason: null, idleSeconds: null, onBattery: null });
    s.verified = true;
    s.tps = { m: tps };
    return s;
  };

  it("sends them only to nodes whose model says tools: true, never to agents from before tool calling", () => {
    const reg = new Registry({} as Store, { ...config, requireVerified: true });
    try {
      reg.sessions.set("old", node("old", undefined, 100)); // fastest, but its agent predates tool calling
      reg.sessions.set("off", node("off", false, 90));
      reg.sessions.set("tools", node("tools", true, 10));
      assert.equal(reg.pick("m", new Set())?.id, "old", "plain requests use the fastest");
      assert.equal(reg.pick("m", new Set(), { tools: true })?.id, "tools");
      assert.equal(reg.hasModel("m", { tools: true }), true);
      const [listed] = reg.listModels();
      assert.deepEqual([listed!.nodes, listed!.toolNodes], [3, 1]);

      reg.sessions.delete("tools");
      assert.equal(reg.pick("m", new Set(), { tools: true }), null);
      assert.equal(reg.hasModel("m", { tools: true }), false, "→ 400 unsupported_feature, not a wait");
      assert.equal(reg.hasModel("m"), true);
    } finally {
      reg.stop();
    }
  });
});

describe("parseChatBody: tools", () => {
  it("normalizes tools, tool_choice and tool turns for the wire", () => {
    const p = parseChatBody({
      model: "m",
      tools: [{ type: "function", function: { name: "f", description: null, parameters: { type: "object" }, strict: true } }],
      tool_choice: "auto",
      parallel_tool_calls: false,
      messages: [
        { role: "developer", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: { a: 1 } } }] },
        { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "ok" }] },
        { role: "tool", tool_call_id: "unknown", content: "?" },
      ],
    });
    assert.deepEqual(p.tools, [{ type: "function", function: { name: "f", parameters: { type: "object" } } }]);
    assert.deepEqual([p.toolChoice, p.parallelToolCalls], ["auto", false]);
    assert.deepEqual(p.messages, [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: '{"a":1}' } }] },
      { role: "tool", content: "ok", tool_call_id: "c1", name: "f" },
      { role: "tool", content: "?", tool_call_id: "unknown" },
    ]);
  });

  it("leaves no tool fields on a request without tools (tool_choice none/auto alone mean nothing)", () => {
    const p = parseChatBody({ model: "m", tool_choice: "none", parallel_tool_calls: true, tools: [], messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(Object.keys(p).sort(), ["body", "messages"]);
  });

  it("refuses what it can't serve, naming the field", () => {
    const paramOf = (extra: Record<string, unknown>) => {
      try {
        parseChatBody({ model: "m", messages: [{ role: "user", content: "hi" }], ...extra });
        return "accepted";
      } catch (err) {
        assert.ok(err instanceof HttpError && err.status === 400);
        return err.extra.param;
      }
    };
    const tool = (name: string) => ({ type: "function", function: { name } });
    assert.equal(paramOf({ tools: Array.from({ length: 129 }, (_, i) => tool(`t${i}`)) }), "tools");
    assert.equal(paramOf({ tools: [{ type: "function", function: { name: "big", description: "x".repeat(MAX_TOOLS_JSON_BYTES) } }] }), "tools");
    assert.equal(paramOf({ tools: [tool("a.b")] }), "tools.0.function.name");
    assert.equal(paramOf({ function_call: "auto" }), "function_call");
    assert.equal(paramOf({ messages: [{ role: "function", name: "f", content: "x" }] }), "messages.0.role");
    assert.equal(paramOf({ messages: [{ role: "user", content: "x", tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }] }] }), "messages.0.tool_calls");
    assert.equal(paramOf({ tools: [tool("a")], tool_choice: { type: "allowed_tools" } }), "tool_choice");
    assert.equal(paramOf({ tools: [tool("a")], tool_choice: "required" }), "accepted");
  });
});

describe("tool calls over HTTP (stub dispatcher)", () => {
  const key: ApiKeyRecord = { id: "k", userId: "u", label: "t", prefix: "sk-p2p-t", createdAt: new Date().toISOString(), revoked: false, spendLimitMicrocents: null, spentMicrocents: 0 };
  const store = { kind: "sqlite", findApiKeyByHash: async () => key, touchApiKey: async () => {}, createRequest: async () => {}, finishRequest: async () => {} } as unknown as Store;
  let seen: CompletionRequest | null = null;
  const call = { id: "call_abc", name: "get_weather", arguments: '{"city":"Paris"}' };
  const run = async (req: CompletionRequest, sink: CompletionSink): Promise<CompletionResult> => {
    seen = req;
    sink.onAssigned();
    sink.onDelta("Checking.");
    sink.onToolCall({ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: "" } });
    sink.onToolCall({ index: 0, function: { arguments: call.arguments } });
    return { status: "completed", text: "Checking.", toolCalls: [call], finishReason: "tool_calls", usage: { promptTokens: 9, completionTokens: 7 }, costMicrocents: 1, attempts: 1, nodes: ["n"], error: null };
  };
  const openai = new OpenAiApi(store, { hasModel: () => true } as unknown as Registry, { run } as unknown as Dispatcher, { ...config, rateLimitRpm: 0 });
  const server = createHttpServer({
    registry: {} as Registry,
    openai,
    admin: { handle: async () => false } as never,
    batches: { handle: async () => false } as never,
    store,
    cfg: { corsOrigins: ["*"], trustProxy: "loopback", healthDbTimeoutMs: 500 },
  });
  let base = "";
  before(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));
  const chat = (body: Record<string, unknown>) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer sk", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "m", tools: TOOLS, tool_choice: "required", messages: [{ role: "user", content: "weather?" }], ...body }),
    });

  it("passes the normalized tools to the dispatcher and streams each call delta in its own chunk", async () => {
    const text = await (await chat({ stream: true })).text();
    assert.deepEqual([seen!.tools, seen!.toolChoice, seen!.parallelToolCalls], [TOOLS, "required", undefined]);
    const chunks = text.split("\n\n").filter((e) => e.startsWith("data: {")).map((e) => JSON.parse(e.slice(6)));
    const deltas = chunks.map((c) => c.choices[0]?.delta);
    assert.deepEqual(deltas.slice(0, 4), [
      { role: "assistant", content: "" },
      { content: "Checking." },
      { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "get_weather", arguments: "" } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"city":"Paris"}' } }] },
    ]);
    assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
    assert.ok(text.endsWith("data: [DONE]\n\n"));
  });

  it("returns content and tool_calls in a non-streamed message", async () => {
    const body: any = await (await chat({})).json();
    assert.deepEqual(body.choices[0], {
      index: 0,
      message: { role: "assistant", content: "Checking.", tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
      logprobs: null,
      finish_reason: "tool_calls",
    });
  });
});
