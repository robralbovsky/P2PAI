// Any local OpenAI-compatible server: mlx_lm.server (Apple MLX), LM Studio, llama.cpp server, vLLM.
//   MLX:  pip install mlx-lm && mlx_lm.server --model mlx-community/Llama-3.2-3B-Instruct-4bit --port 8080
// Tool calling is passed through as OpenAI's tools / tool_choice / parallel_tool_calls. Whether a server parses tool
// calls depends on how it was started (llama-server --jinja, vllm --enable-auto-tool-choice --tool-call-parser …),
// which this API can't tell, so models are offered for tool calling only with --tools on.
import type { ModelInfo, ToolCallDelta, WireMessage } from "@p2pai/shared";
import { z } from "zod";
import { type Backend, BackendError, type GenerateRequest, type GenerateResult, type OnDelta, httpError, lines, withContinuation } from "./types";

const Models = z.object({ data: z.array(z.object({ id: z.string() })) });
const ToolCallChunk = z.object({
  index: z.number().int().nonnegative().optional(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).partial().nullish(),
});
const StreamChunk = z.object({
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullable().optional(), tool_calls: z.array(ToolCallChunk).nullish() }).partial().optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .optional(),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).nullable().optional(),
});

/** Wire messages in exactly OpenAI's shape (servers validate strictly: no extra fields such as a tool's name). */
export function toOpenAiMessages(messages: WireMessage[]) {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", content: m.content, tool_call_id: m.tool_call_id ?? "" };
    if (m.tool_calls?.length) return { role: m.role, content: m.content, tool_calls: m.tool_calls };
    return { role: m.role, content: m.content };
  });
}

/**
 * Server tool-call deltas → wire deltas: calls numbered in order of first appearance, each one starting with its
 * function name (arguments that arrive before the name are held until it does).
 */
export class ToolDeltaMapper {
  private readonly calls = new Map<number, { index: number | null; name: string; args: string }>();
  private next = 0;

  map(chunks: z.infer<typeof ToolCallChunk>[]): ToolCallDelta[] {
    const out: ToolCallDelta[] = [];
    for (const c of chunks) {
      const key = c.index ?? 0;
      let call = this.calls.get(key);
      if (!call) this.calls.set(key, (call = { index: null, name: "", args: "" }));
      const args = c.function?.arguments ?? "";
      if (call.index === null) {
        call.name += c.function?.name ?? "";
        call.args += args;
        if (!call.name) continue;
        call.index = this.next++;
        out.push({ index: call.index, name: call.name, ...(call.args ? { arguments: call.args } : {}) });
      } else if (args) {
        out.push({ index: call.index, arguments: args });
      }
    }
    return out;
  }
}

export class OpenAiCompatBackend implements Backend {
  readonly kind = "openai-compat" as const;
  constructor(readonly url = "http://127.0.0.1:8080", private readonly apiKey?: string) {}

  private headers() {
    return { "Content-Type": "application/json", ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) };
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await fetch(`${this.url}/v1/models`, { headers: this.headers(), signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw await httpError(res, "openai-compat /v1/models");
    // Weight size is unknown over this API → bandwidth ceiling check is skipped for these models.
    return Models.parse(await res.json()).data.map((m) => ({
      id: m.id,
      backend: this.kind,
      sizeBytes: null,
      quantization: m.id.match(/(\d+)-?bit/i)?.[0] ?? null,
      moe: null,
      tools: null,
    }));
  }

  async generate(req: GenerateRequest, onDelta: OnDelta, signal: AbortSignal): Promise<GenerateResult> {
    let res: Response;
    try {
      res = await fetch(`${this.url}/v1/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: req.model,
          messages: toOpenAiMessages(withContinuation(req)),
          stream: true,
          stream_options: { include_usage: true },
          ...req.params,
          ...(req.tools?.length ? { tools: req.tools } : {}),
          ...(req.tools?.length && req.toolChoice !== undefined ? { tool_choice: req.toolChoice } : {}),
          ...(req.tools?.length && req.parallelToolCalls !== undefined ? { parallel_tool_calls: req.parallelToolCalls } : {}),
        }),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new BackendError(`backend unreachable at ${this.url}: ${String(err)}`, true);
    }
    if (!res.ok || !res.body) throw await httpError(res, "openai-compat /v1/chat/completions");

    const toolDeltas = new ToolDeltaMapper();
    let finishReason: GenerateResult["finishReason"] = "stop";
    let usage: GenerateResult["usage"] = null;
    for await (const line of lines(res.body)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") break;
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const c = StreamChunk.safeParse(json);
      if (!c.success) continue;
      const choice = c.data.choices?.[0];
      const text = choice?.delta?.content;
      if (text) onDelta(text);
      const calls = req.tools?.length && choice?.delta?.tool_calls?.length ? toolDeltas.map(choice.delta.tool_calls) : [];
      if (calls.length) onDelta("", calls);
      // "tool_calls" travels as "stop": the orchestrator reports tool_calls itself when calls were delivered.
      if (choice?.finish_reason) finishReason = choice.finish_reason === "length" ? "length" : "stop";
      if (c.data.usage) usage = { promptTokens: c.data.usage.prompt_tokens, completionTokens: c.data.usage.completion_tokens };
    }
    return { finishReason, usage };
  }
}
