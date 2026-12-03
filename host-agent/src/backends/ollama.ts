// Ollama backend (https://github.com/ollama/ollama/blob/main/docs/api.md). Works on macOS (Metal),
// Windows/Linux (CUDA/ROCm/CPU). Streams NDJSON from /api/chat.
// Tool calling: Ollama parses the model's tool calls itself and sends each one whole once it is complete, with
// arguments as an object. It has no tool_choice or parallel_tool_calls: "none" sends no tools, a named function sends
// only that tool, "required" is best effort, and the orchestrator drops extra calls when parallel calls are off.
import type { ModelInfo, ToolCallDelta, WireMessage, WireTool } from "@p2pai/shared";
import { z } from "zod";
import { type Backend, BackendError, type GenerateRequest, type GenerateResult, type OnDelta, argumentsObject, httpError, lines, withContinuation } from "./types";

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
 * verification, and are not this machine's hardware selling inference, so they are never advertised.
 */
export function isOllamaCloudModel(m: Pick<OllamaTag, "name" | "size" | "remote_host" | "remote_model">): boolean {
  if (m.remote_host || m.remote_model) return true;
  if (m.size === 0) return true;
  return isCloudModelName(m.name);
}

/** A `:cloud` / `-cloud` tag name (any case, optionally followed by `:latest`), e.g. `glm-5.4:cloud`, `gpt-oss:120b-cloud`. */
export function isCloudModelName(name: string): boolean {
  return /[:-]cloud(:latest)?$/i.test(name.trim());
}

/** The ids in a --models list that name cloud proxies. Any backend: VRAMGrid sells local GPU capacity only. */
export function cloudModelIds(ids: readonly string[] | null): string[] {
  return (ids ?? []).filter(isCloudModelName);
}

export const cloudModelsRejected = (ids: readonly string[]) =>
  `--models lists ${ids.join(", ")}: :cloud / -cloud models run remotely (Ollama Cloud), not on this machine's GPU. ` +
  "VRAMGrid only hosts local GPU models, so they can't be served. Remove them from --models (ollama pull a local model instead).";

const isChatModel = (m: OllamaTag) => !/embed/i.test(m.name) && m.details?.family !== "bert" && m.details?.family !== "nomic-bert";

/**
 * Splits /api/tags into what the agent may advertise and the cloud proxies it skipped. Cloud proxies are
 * skipped even when --models names them (the CLI and `doctor` reject that before getting here).
 */
export function selectOllamaModels(tags: OllamaTag[]): { local: OllamaTag[]; hiddenCloud: string[] } {
  const local: OllamaTag[] = [];
  const hiddenCloud: string[] = [];
  for (const m of tags.filter(isChatModel)) {
    if (isOllamaCloudModel(m)) hiddenCloud.push(m.name);
    else local.push(m);
  }
  return { local, hiddenCloud };
}

export const OLLAMA_CLOUD_HINT =
  "Ollama :cloud tags run remotely on ollama.com, not on this machine, so the agent ignores them. " +
  "VRAMGrid only hosts local GPU models: pull one (ollama pull llama3.2:3b).";

const ChatLine = z.object({
  message: z
    .object({
      content: z.string().optional(),
      tool_calls: z.array(z.object({ function: z.object({ name: z.string().min(1), arguments: z.unknown().optional() }) })).optional(),
    })
    .partial()
    .optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
  error: z.string().optional(),
});

/** Wire messages in /api/chat's shape: tool calls with object arguments, tool results with the function's name. */
export function toOllamaMessages(messages: WireMessage[]) {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", content: m.content, ...(m.name ? { tool_name: m.name } : {}) };
    if (m.tool_calls?.length) {
      return { role: m.role, content: m.content, tool_calls: m.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: argumentsObject(c.function.arguments) } })) };
    }
    return { role: m.role, content: m.content };
  });
}

/** The tools to send for this tool_choice (Ollama can't be told how to choose), or undefined for none. */
export function ollamaTools(req: Pick<GenerateRequest, "tools" | "toolChoice">): WireTool[] | undefined {
  const choice = req.toolChoice;
  if (!req.tools?.length || choice === "none") return undefined;
  const tools = typeof choice === "object" ? req.tools.filter((t) => t.function.name === choice.function.name) : req.tools;
  // Ollama reads parameters into a typed struct: give functions without parameters an empty object schema.
  return tools.map((t) => ({ type: "function", function: { ...t.function, parameters: t.function.parameters ?? { type: "object", properties: {} } } }));
}

interface ShowInfo {
  moe: boolean | null;
  tools: boolean | null;
}

export class OllamaBackend implements Backend {
  readonly kind = "ollama" as const;
  private readonly showCache = new Map<string, ShowInfo>();

  /** Cloud proxy tags skipped by the last listModels() call (for warnings and `doctor`). */
  hiddenCloudModels: string[] = [];

  constructor(readonly url = "http://127.0.0.1:11434") {}

  /**
   * /api/show, cached by digest: MoE from model_info (expert_count), tool calling from `capabilities` (Ollama 0.6.4+;
   * older versions don't list capabilities, so null: not offered for tools unless the host passes --tools on).
   * A failed lookup (Ollama busy loading a model) is not cached, so the next model refresh asks again.
   */
  private async show(name: string, digest: string | undefined): Promise<ShowInfo> {
    const key = digest ?? name;
    const cached = this.showCache.get(key);
    if (cached) return cached;
    try {
      const res = await fetch(`${this.url}/api/show`, { method: "POST", body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(5000) });
      if (!res.ok) return { moe: null, tools: null };
      const body = (await res.json()) as { model_info?: Record<string, unknown>; capabilities?: unknown };
      const info: ShowInfo = {
        moe: Object.entries(body.model_info ?? {}).some(([k, v]) => k.endsWith(".expert_count") && Number(v) > 1),
        tools: Array.isArray(body.capabilities) ? body.capabilities.includes("tools") : null,
      };
      this.showCache.set(key, info);
      return info;
    } catch {
      return { moe: null, tools: null };
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await fetch(`${this.url}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw await httpError(res, "ollama /api/tags");
    const tags = Tags.parse(await res.json());
    const { local, hiddenCloud } = selectOllamaModels(tags.models);
    this.hiddenCloudModels = hiddenCloud;
    return Promise.all(
      local.map(async (m) => {
        const info = await this.show(m.name, m.digest);
        return {
          id: m.name,
          backend: this.kind,
          sizeBytes: m.size ?? null,
          quantization: m.details?.quantization_level ?? null,
          moe: info.moe,
          tools: info.tools,
        };
      }),
    );
  }

  async generate(req: GenerateRequest, onDelta: OnDelta, signal: AbortSignal): Promise<GenerateResult> {
    const p = req.params;
    const options: Record<string, unknown> = {};
    if (p.temperature !== undefined) options.temperature = p.temperature;
    if (p.top_p !== undefined) options.top_p = p.top_p;
    if (p.max_tokens !== undefined) options.num_predict = p.max_tokens;
    if (p.stop) options.stop = p.stop;
    if (p.seed !== undefined) options.seed = p.seed;
    if (p.presence_penalty !== undefined) options.presence_penalty = p.presence_penalty;
    if (p.frequency_penalty !== undefined) options.frequency_penalty = p.frequency_penalty;

    const tools = ollamaTools(req);
    let res: Response;
    try {
      res = await fetch(`${this.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // A trailing assistant message makes Ollama continue it (used for failover continuation).
        body: JSON.stringify({ model: req.model, messages: toOllamaMessages(withContinuation(req)), ...(tools ? { tools } : {}), stream: true, options, keep_alive: "15m" }),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new BackendError(`ollama unreachable at ${this.url}: ${String(err)}`, true);
    }
    if (!res.ok || !res.body) throw await httpError(res, "ollama /api/chat");

    let calls = 0;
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
      const toolCalls = tools ? d.message?.tool_calls : undefined;
      if (toolCalls?.length) {
        const deltas: ToolCallDelta[] = toolCalls.map((c) => {
          const a = c.function.arguments;
          return { index: calls++, name: c.function.name, arguments: typeof a === "string" ? a : JSON.stringify(a ?? {}) };
        });
        onDelta("", deltas);
      }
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
