// Ollama backend (https://github.com/ollama/ollama/blob/main/docs/api.md). Works on macOS (Metal),
// Windows/Linux (CUDA/ROCm/CPU). Streams NDJSON from /api/chat.
import type { ModelInfo } from "@p2pai/shared";
import { z } from "zod";
import { type Backend, BackendError, type GenerateRequest, type GenerateResult, httpError, lines, withContinuation } from "./types";

const TagEntry = z.object({
  name: z.string(),
  size: z.number().optional(),
  // Set on `:cloud` tags: Ollama forwards those to ollama.com instead of running local weights.
  remote_host: z.string().nullish(),
  remote_model: z.string().nullish(),
  digest: z.string().optional(),
  details: z.object({ quantization_level: z.string().optional(), family: z.string().optional() }).partial().optional(),
});
export type OllamaTag = z.infer<typeof TagEntry>;

const Tags = z.object({ models: z.array(TagEntry) });

/**
 * Ollama `:cloud` tags (e.g. `gpt-oss:120b-cloud`) are proxies: /api/tags lists them, but every request
 * is forwarded to ollama.com. They have no local weights (size 0), would fail or skew the bandwidth-based
 * verification, and are not this machine's hardware selling inference, so they are not discovered by default.
 */
export function isOllamaCloudModel(m: Pick<OllamaTag, "name" | "size" | "remote_host" | "remote_model">): boolean {
  if (m.remote_host || m.remote_model) return true;
  if (m.size === 0) return true;
  return /[:-]cloud(:latest)?$/i.test(m.name.trim());
}

const isChatModel = (m: OllamaTag) => !/embed/i.test(m.name) && m.details?.family !== "bert" && m.details?.family !== "nomic-bert";

/**
 * Splits /api/tags into what the agent may advertise and the cloud proxies it skipped. `allow` is the
 * host's explicit --models list: tags named there are kept even when they are cloud proxies.
 */
export function selectOllamaModels(tags: OllamaTag[], allow: readonly string[] | null): { local: OllamaTag[]; hiddenCloud: string[] } {
  const local: OllamaTag[] = [];
  const hiddenCloud: string[] = [];
  for (const m of tags.filter(isChatModel)) {
    if (isOllamaCloudModel(m) && !allow?.includes(m.name)) hiddenCloud.push(m.name);
    else local.push(m);
  }
  return { local, hiddenCloud };
}

export const OLLAMA_CLOUD_HINT =
  "Ollama :cloud tags run remotely on ollama.com, not on this machine, so the agent ignores them. " +
  "Pull a local model (ollama pull llama3.2:3b), or name the cloud tag in --models to serve it anyway.";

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

  /** Cloud proxy tags skipped by the last listModels() call (for warnings and `doctor`). */
  hiddenCloudModels: string[] = [];

  /** `allowModels` = the host's explicit --models list (null: discover every local model). */
  constructor(
    readonly url = "http://127.0.0.1:11434",
    private readonly allowModels: readonly string[] | null = null,
  ) {}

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
    const { local, hiddenCloud } = selectOllamaModels(tags.models, this.allowModels);
    this.hiddenCloudModels = hiddenCloud;
    return Promise.all(
      local.map(async (m) => ({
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
