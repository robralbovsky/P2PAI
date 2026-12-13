// OpenRouter provider feed: GET /network/openrouter/models, the list of models OpenRouter polls to route traffic to us,
// in its provider model document format (schema_version 2.x, openrouter.ai/docs/guides/community/for-providers).
// /v1/models can't double as this feed: OpenRouter rejects any document with unknown root keys, and OpenAI clients
// need `object` / `owned_by` there. Prices come from the same place as /v1/models (the most any host charges), so the
// feed never quotes less than we bill. A model missing from a poll is hidden by OpenRouter until it comes back.
import { z } from "zod";
import { type ModelPriceOverrides, modelPrice, routePrice, usdPerTokenString } from "@p2pai/shared/pricing";
import type { Registry } from "../nodes/registry";

export const OPENROUTER_SCHEMA_VERSION = "2.4";

/** OpenRouter's quantization labels. */
export const QUANTIZATIONS = ["int4", "int8", "fp4", "mxfp4", "nvfp4", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32"] as const;
export type Quantization = (typeof QUANTIZATIONS)[number];

/**
 * P2P_OPENROUTER_MODELS: JSON, model id → what OpenRouter needs that hosts don't report, e.g.
 * {"qwen3.5:9b": {"slug": "qwen/qwen3.5-9b", "huggingFaceId": "Qwen/Qwen3.5-9B", "contextLength": 32768}}.
 * Set = only these models are listed (the ones the operator chose to offer there). Unset = every served model.
 */
const OpenRouterModel = z
  .object({
    name: z.string().min(1).max(200).optional(),
    slug: z.string().min(1).max(200).optional(),
    huggingFaceId: z.string().min(1).max(200).optional(),
    contextLength: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    /** Overrides what hosts report; null = don't declare one. */
    quantization: z.enum(QUANTIZATIONS).nullable().optional(),
  })
  .strict();
export type OpenRouterModelConfig = z.infer<typeof OpenRouterModel>;
const OpenRouterModelsJson = z.record(z.string().min(1).max(200), OpenRouterModel);

export function parseOpenRouterModels(raw: string | undefined): Record<string, OpenRouterModelConfig> | null {
  if (!raw || !raw.trim()) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`P2P_OPENROUTER_MODELS is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = OpenRouterModelsJson.safeParse(json);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new Error(`Invalid P2P_OPENROUTER_MODELS at ${i?.path.join(".") || "(root)"}: ${i?.message ?? "bad value"}`);
  }
  return parsed.data;
}

/** A host's label (Ollama "Q4_K_M", MLX "4bit", "F16") as OpenRouter's enum value; null when there is none for it (Q5, Q6). */
export function toOpenRouterQuantization(label: string): Quantization | null {
  const l = label.trim().toLowerCase();
  if ((QUANTIZATIONS as readonly string[]).includes(l)) return l as Quantization;
  if (/^(i?q4|4[-_]?bit)/.test(l)) return "int4";
  if (/^(q8|8[-_]?bit)/.test(l)) return "int8";
  if (l === "f16") return "fp16";
  if (l === "f32") return "fp32";
  return null;
}

/** The model's quantization if every host that reports one agrees, else null (hosts with different builds). */
export function commonQuantization(labels: readonly string[]): Quantization | null {
  const mapped = new Set(labels.map(toOpenRouterQuantization));
  if (mapped.size !== 1) return null;
  return [...mapped][0] ?? null;
}

/** What a request may set (`parseChatBody`), as OpenRouter parameter descriptors. */
const TEXT_PARAMETERS = {
  max_tokens: { type: "integer", min: 1 },
  temperature: { type: "range", min: 0, max: 2 },
  top_p: { type: "range", min: 0, max: 1 },
  stop: { type: "array", max_items: 4 },
  seed: { type: "integer" },
  presence_penalty: { type: "range", min: -2, max: 2 },
  frequency_penalty: { type: "range", min: -2, max: 2 },
} as const;
const TOOL_PARAMETERS = {
  tools: { type: "boolean" },
  tool_choice: { type: "enum", values: ["none", "auto", "required"] },
  parallel_tool_calls: { type: "boolean" },
} as const;

/**
 * Media inputs we decline. Hosts get text only (`parseChatBody` refuses other content parts with a 400), but OpenRouter
 * routes media to any endpoint that doesn't declare `sources` for that modality, even one listing only text input. An
 * entry with empty sources sends those requests to other providers (the guide's recipe for text-only endpoints). It is
 * harmless for a model that takes no media. Audio can't be declined this way: OpenRouter ignores `sources` on audio.
 */
const DECLINED_MEDIA = ["image", "file", "video"] as const;
const declinedMedia = () => DECLINED_MEDIA.map((type) => ({ type, supported_inputs: { sources: { type: "enum", values: [] as string[] } } }));

type ListedModel = ReturnType<Registry["listModels"]>[number];

/**
 * Model documents for the standard route. `:trusted` and batch pricing are left out: OpenRouter would list them as
 * separate endpoints, and both are ours to offer later.
 */
export function openRouterModelDocs(models: readonly ListedModel[], opts: { modelPrices: ModelPriceOverrides; offered: Record<string, OpenRouterModelConfig> | null }) {
  const docs = [];
  for (const m of models) {
    const extra = opts.offered ? opts.offered[m.id] : {};
    if (!extra) continue;
    const { price } = routePrice(modelPrice(m.id, m.maxSizeBytes, opts.modelPrices), { trusted: false, batch: false });
    const quantization = extra.quantization !== undefined ? extra.quantization : commonQuantization(m.quantizations);
    docs.push({
      schema_version: OPENROUTER_SCHEMA_VERSION,
      id: m.id,
      name: extra.name ?? m.id,
      created: m.created,
      ...(extra.huggingFaceId ? { hugging_face_id: extra.huggingFaceId } : {}),
      ...(quantization ? { quantization } : {}),
      input_modalities: [
        {
          type: "text",
          ...(extra.contextLength ? { supported_inputs: { max_context_length: { value: extra.contextLength, unit: "token" } } } : {}),
          pricing: [{ type: "prompt", unit: "token", cost_usd: usdPerTokenString(price.promptMicrocentsPerToken) }],
        },
        ...declinedMedia(),
      ],
      output_modalities: [
        {
          type: "text",
          streaming: true,
          ...(extra.maxOutputTokens ? { max_length: { value: extra.maxOutputTokens, unit: "token" } } : {}),
          supported_parameters: m.toolNodes > 0 ? { ...TEXT_PARAMETERS, ...TOOL_PARAMETERS } : { ...TEXT_PARAMETERS },
          pricing: [{ type: "completion", unit: "token", cost_usd: usdPerTokenString(price.completionMicrocentsPerToken) }],
        },
      ],
      is_ready: true,
      ...(extra.slug ? { openrouter: { slug: extra.slug } } : {}),
    });
  }
  return { data: docs };
}
