// Any local OpenAI-compatible server: mlx_lm.server (Apple MLX), LM Studio, llama.cpp server, vLLM.
//   MLX:  pip install mlx-lm && mlx_lm.server --model mlx-community/Llama-3.2-3B-Instruct-4bit --port 8080
import type { ModelInfo } from "@p2pai/shared";
import { z } from "zod";
import { type Backend, BackendError, type GenerateRequest, type GenerateResult, httpError, lines, withContinuation } from "./types";

const Models = z.object({ data: z.array(z.object({ id: z.string() })) });
const StreamChunk = z.object({
  choices: z
    .array(z.object({ delta: z.object({ content: z.string().nullable().optional() }).partial().optional(), finish_reason: z.string().nullable().optional() }))
    .optional(),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).nullable().optional(),
});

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
    }));
  }

  async generate(req: GenerateRequest, onDelta: (t: string) => void, signal: AbortSignal): Promise<GenerateResult> {
    let res: Response;
    try {
      res = await fetch(`${this.url}/v1/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: req.model,
          messages: withContinuation(req),
          stream: true,
          stream_options: { include_usage: true },
          ...req.params,
        }),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new BackendError(`backend unreachable at ${this.url}: ${String(err)}`, true);
    }
    if (!res.ok || !res.body) throw await httpError(res, "openai-compat /v1/chat/completions");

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
      if (choice?.finish_reason) finishReason = choice.finish_reason === "length" ? "length" : "stop";
      if (c.data.usage) usage = { promptTokens: c.data.usage.prompt_tokens, completionTokens: c.data.usage.completion_tokens };
    }
    return { finishReason, usage };
  }
}
