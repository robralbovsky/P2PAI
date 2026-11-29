// Ollama backend (https://github.com/ollama/ollama/blob/main/docs/api.md). Works on macOS (Metal),
// Windows/Linux (CUDA/ROCm/CPU). Streams NDJSON from /api/chat.
import type { ModelInfo } from "@p2pai/shared";
import { z } from "zod";
import { type Backend, BackendError, type GenerateRequest, type GenerateResult, httpError, lines, withContinuation } from "./types";

const Tags = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      size: z.number().optional(),
      digest: z.string().optional(),
      details: z.object({ quantization_level: z.string().optional(), family: z.string().optional() }).partial().optional(),
    }),
  ),
});

const ChatLine = z.object({
  message: z.object({ content: z.string().optional() }).partial().optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
  error: z.string().optional(),
});

export class OllamaBackend implements Backend {
  readonly kind = "ollama" as const;
  private readonly moeCache = new Map<string, boolean | null>();

  constructor(readonly url = "http://127.0.0.1:11434") {}

  /** MoE detection via /api/show model_info (expert_count). Cached by digest. */
  private async isMoe(name: string, digest: string | undefined): Promise<boolean | null> {
    const key = digest ?? name;
    if (this.moeCache.has(key)) return this.moeCache.get(key)!;
    let moe: boolean | null = null;
    try {
      const res = await fetch(`${this.url}/api/show`, { method: "POST", body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const info = ((await res.json()) as { model_info?: Record<string, unknown> }).model_info ?? {};
        moe = Object.entries(info).some(([k, v]) => k.endsWith(".expert_count") && Number(v) > 1);
      }
    } catch {
      moe = null;
    }
    this.moeCache.set(key, moe);
    return moe;
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await fetch(`${this.url}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw await httpError(res, "ollama /api/tags");
    const tags = Tags.parse(await res.json());
    return Promise.all(
      tags.models
        .filter((m) => !/embed/i.test(m.name) && m.details?.family !== "bert" && m.details?.family !== "nomic-bert")
        .map(async (m) => ({
          id: m.name,
          backend: this.kind,
          sizeBytes: m.size ?? null,
          quantization: m.details?.quantization_level ?? null,
          moe: await this.isMoe(m.name, m.digest),
        })),
    );
  }

  async generate(req: GenerateRequest, onDelta: (t: string) => void, signal: AbortSignal): Promise<GenerateResult> {
    const p = req.params;
    const options: Record<string, unknown> = {};
    if (p.temperature !== undefined) options.temperature = p.temperature;
    if (p.top_p !== undefined) options.top_p = p.top_p;
    if (p.max_tokens !== undefined) options.num_predict = p.max_tokens;
    if (p.stop) options.stop = p.stop;
    if (p.seed !== undefined) options.seed = p.seed;
    if (p.presence_penalty !== undefined) options.presence_penalty = p.presence_penalty;
    if (p.frequency_penalty !== undefined) options.frequency_penalty = p.frequency_penalty;

    let res: Response;
    try {
      res = await fetch(`${this.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // A trailing assistant message makes Ollama continue it (used for failover continuation).
        body: JSON.stringify({ model: req.model, messages: withContinuation(req), stream: true, options, keep_alive: "15m" }),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new BackendError(`ollama unreachable at ${this.url}: ${String(err)}`, true);
    }
    if (!res.ok || !res.body) throw await httpError(res, "ollama /api/chat");

    for await (const line of lines(res.body)) {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        continue;
      }
      const parsed = ChatLine.safeParse(json);
      if (!parsed.success) continue;
      const d = parsed.data;
      if (d.error) throw new BackendError(`ollama: ${d.error}`, true);
      const text = d.message?.content;
      if (text) onDelta(text);
      if (d.done) {
        return {
          finishReason: d.done_reason === "length" ? "length" : "stop",
          usage:
            d.prompt_eval_count !== undefined || d.eval_count !== undefined
              ? { promptTokens: d.prompt_eval_count ?? 0, completionTokens: d.eval_count ?? 0 }
              : null,
        };
      }
    }
    throw new BackendError("ollama stream ended without done", true);
  }
}
