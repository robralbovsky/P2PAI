// Per-model rates as /v1/models advertises them, for /pricing and /buyer. Pure (no Next/server imports) so it is
// unit-tested from orchestrator/test/model-rates.test.ts.
//
// The rate shown is the `pricing` the orchestrator sends (modelPrice → routePrice, the same functions that bill),
// parsed back to integer µ¢ per token, never recomputed here: a P2P_MODEL_PRICES override only the orchestrator knows
// would otherwise show the size-tier price instead of the billed one.
import { z } from "zod";
import {
  TRUSTED_PRICE_MULTIPLIER,
  TRUSTED_SUFFIX,
  type ModelPrice,
  type PriceTier,
  tierForPrice,
  usdPerTokenStringToMicrocents,
} from "@p2pai/shared/pricing";

const PricingStrings = z.object({ prompt: z.string().max(32), completion: z.string().max(32) });

/** The fields of one /v1/models entry the rate tables use. Anything else is ignored. */
const ModelEntry = z.object({
  id: z.string().min(1).max(200),
  pricing: PricingStrings.optional(),
  p2p: z
    .object({
      hosts: z.number().int().nonnegative().optional(),
      available_hosts: z.number().int().nonnegative().optional(),
      trusted: z.boolean().optional(),
    })
    .optional(),
});

export interface ModelRate {
  id: string;
  /** `<model>:trusted` route (vetted hosts only, priced at TRUSTED_PRICE_MULTIPLIER). */
  trusted: boolean;
  /** Per-token price in µ¢ (== cents per 1M tokens). Null if the orchestrator sent none or an unparseable one. */
  price: ModelPrice | null;
  /** Size tier the base price matches, "custom" for an operator price override, null when there is no price. */
  tier: PriceTier["name"] | "custom" | null;
  hosts: number;
  availableHosts: number;
}

function parsePrice(p: z.infer<typeof PricingStrings> | undefined): ModelPrice | null {
  if (!p) return null;
  const prompt = usdPerTokenStringToMicrocents(p.prompt);
  const completion = usdPerTokenStringToMicrocents(p.completion);
  return prompt === null || completion === null ? null : { promptMicrocentsPerToken: prompt, completionMicrocentsPerToken: completion };
}

/** The normal-route price a trusted price was scaled from, if it divides exactly (scalePrice keeps tier prices integral). */
function unscaleTrusted(p: ModelPrice): ModelPrice | null {
  const f = TRUSTED_PRICE_MULTIPLIER;
  const prompt = p.promptMicrocentsPerToken / f;
  const completion = p.completionMicrocentsPerToken / f;
  return Number.isInteger(prompt) && Number.isInteger(completion) ? { promptMicrocentsPerToken: prompt, completionMicrocentsPerToken: completion } : null;
}

export function modelRate(raw: unknown): ModelRate | null {
  const parsed = ModelEntry.safeParse(raw);
  if (!parsed.success) return null;
  const m = parsed.data;
  const trusted = m.p2p?.trusted ?? m.id.endsWith(TRUSTED_SUFFIX);
  const price = parsePrice(m.pricing);
  const base = price && (trusted ? unscaleTrusted(price) : price);
  return {
    id: m.id,
    trusted,
    price,
    tier: price ? ((base && tierForPrice(base)?.name) ?? "custom") : null,
    hosts: m.p2p?.hosts ?? 0,
    availableHosts: m.p2p?.available_hosts ?? 0,
  };
}

const baseId = (r: ModelRate) => (r.trusted && r.id.endsWith(TRUSTED_SUFFIX) ? r.id.slice(0, -TRUSTED_SUFFIX.length) : r.id);

/** Rates for a /v1/models `data` array; malformed entries are dropped. Sorted by model, each `:trusted` right after its model. */
export function modelRates(models: readonly unknown[]): ModelRate[] {
  return models
    .map(modelRate)
    .filter((r): r is ModelRate => r !== null)
    .sort((a, b) => baseId(a).localeCompare(baseId(b)) || Number(a.trusted) - Number(b.trusted));
}
