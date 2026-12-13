// Network pricing. All money is integer micro-cents (1 USD = 100 cents = 100,000,000 µ¢),
// so per-token prices stay integral and sums never accumulate float error.
//   price per token in µ¢  ==  price per 1M tokens in cents
// e.g. 6 µ¢/token = 6¢ per 1M tokens = $0.06 / 1M.

export const MICROCENTS_PER_USD = 100_000_000;
/** Share of the buyer price paid to the host that did the work. */
export const HOST_PAYOUT_SHARE = 0.8;
/** Free credits every new account starts with ($1.00). Granted by supabase/migrations/003_starter_credits.sql. */
export const STARTER_CREDIT_MICROCENTS = 100_000_000;
/**
 * Bonus a host gets for taking earnings as API credit instead of cash ($1 earned → $1.25 credit). The bonus
 * is starter credit (never paid out again). Hard-coded as `avail / 4` in 005_host_earnings.sql; a test keeps them equal.
 */
export const HOST_CREDIT_BONUS = 0.25;
/**
 * Smallest cash payout. Stripe Connect charges per active account and per payout, so small payouts can cost
 * more than they are worth; below this, earnings wait (or are converted to credit).
 */
export const MIN_CASH_PAYOUT_MICROCENTS = 25 * 100_000_000;
/**
 * Founding Host Beta: the first this-many accounts whose machine passed verification pay no platform fee.
 * The ledger still pays the standard share; the rest is settled by hand with the operator script in orchestrator/scripts.
 */
export const FOUNDING_HOST_SLOTS = 15;

/** A per-token price. µ¢ per token == cents per 1M tokens (6 µ¢/token = $0.06 / 1M). */
export interface ModelPrice {
  promptMicrocentsPerToken: number;
  completionMicrocentsPerToken: number;
}

export interface PriceTier extends ModelPrice {
  name: "small" | "medium" | "large";
  /** Upper bound on model weight size for this tier (bytes). */
  maxBytes: number;
  /** Rough parameter count that fits the weight bound, for price lists (tiers are set by weight bytes, not parameters). */
  paramsHint: string;
}

export const PRICE_TIERS: PriceTier[] = [
  { name: "small", maxBytes: 5e9, paramsHint: "up to ~8B at 4-bit", promptMicrocentsPerToken: 2, completionMicrocentsPerToken: 6 },
  { name: "medium", maxBytes: 20e9, paramsHint: "~8B to ~32B at 4-bit", promptMicrocentsPerToken: 8, completionMicrocentsPerToken: 24 },
  { name: "large", maxBytes: Infinity, paramsHint: "over ~32B", promptMicrocentsPerToken: 20, completionMicrocentsPerToken: 60 },
];

/** Unknown size (e.g. MLX over HTTP) is billed as medium. */
export function tierFor(sizeBytes: number | null | undefined): PriceTier {
  if (!sizeBytes) return PRICE_TIERS[1]!;
  return PRICE_TIERS.find((t) => sizeBytes <= t.maxBytes) ?? PRICE_TIERS[PRICE_TIERS.length - 1]!;
}

/** Operator price list (P2P_MODEL_PRICES): model id → price. Models not listed are priced by size tier. */
export type ModelPriceOverrides = Readonly<Record<string, ModelPrice>>;

/**
 * Built-in per-model prices (µ¢ per token == cents per 1M tokens), shipped with the code so every deploy
 * agrees without env changes. P2P_MODEL_PRICES still wins over these; unlisted models are priced by size tier.
 */
export const MODEL_PRICES: ModelPriceOverrides = {
  "qwen3.5:9b": { promptMicrocentsPerToken: 4, completionMicrocentsPerToken: 12 }, // $0.04 / $0.12 per 1M
  "gemma4:12b": { promptMicrocentsPerToken: 5, completionMicrocentsPerToken: 15 }, // $0.05 / $0.15 per 1M
};

/**
 * Price of a model on the normal route. An operator override wins (set one for rare community fine-tunes that no
 * data center serves, where there is no market price to undercut), then MODEL_PRICES, then the size tier of its weights.
 */
export function modelPrice(model: string, sizeBytes: number | null | undefined, overrides: ModelPriceOverrides = {}): ModelPrice {
  const o = Object.hasOwn(overrides, model) ? overrides[model] : Object.hasOwn(MODEL_PRICES, model) ? MODEL_PRICES[model] : undefined;
  if (o) return { promptMicrocentsPerToken: o.promptMicrocentsPerToken, completionMicrocentsPerToken: o.completionMicrocentsPerToken };
  const t = tierFor(sizeBytes);
  return { promptMicrocentsPerToken: t.promptMicrocentsPerToken, completionMicrocentsPerToken: t.completionMicrocentsPerToken };
}

/** Multiply a price, keeping it integral and never rounding a non-zero price down to free. */
export function scalePrice(p: ModelPrice, factor: number): ModelPrice {
  const s = (v: number) => (v === 0 ? 0 : Math.max(1, Math.round(v * factor)));
  return { promptMicrocentsPerToken: s(p.promptMicrocentsPerToken), completionMicrocentsPerToken: s(p.completionMicrocentsPerToken) };
}

/** "USD per 1M tokens" (how prices are configured) → µ¢ per token. Must be a multiple of $0.01 / 1M. */
export function perMillionUsdToMicrocents(usd: number): number | null {
  const m = usd * 100;
  if (!Number.isFinite(m) || m < 0 || Math.abs(m - Math.round(m)) > 1e-9) return null;
  return Math.round(m);
}

/** OpenRouter-style price string: USD per single token, e.g. 6 µ¢ → "0.00000006". */
export function usdPerTokenString(microcentsPerToken: number): string {
  return (microcentsPerToken / MICROCENTS_PER_USD).toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * Inverse of usdPerTokenString: "0.00000006" → 6 µ¢ per token. Decimal string arithmetic, no float rounding.
 * Null unless it is a non-negative decimal with at most 8 fractional digits (whole µ¢), so a malformed or
 * fractional price is never shown as something we bill.
 */
export function usdPerTokenStringToMicrocents(usd: string): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,10}))?$/.exec(usd);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(10, "0");
  if (frac.slice(8) !== "00") return null;
  return Number(m[1]) * MICROCENTS_PER_USD + Number(frac.slice(0, 8));
}

/** The size tier whose rates are exactly this price, or null (an operator override in P2P_MODEL_PRICES). */
export function tierForPrice(p: ModelPrice): PriceTier | null {
  return (
    PRICE_TIERS.find((t) => t.promptMicrocentsPerToken === p.promptMicrocentsPerToken && t.completionMicrocentsPerToken === p.completionMicrocentsPerToken) ??
    null
  );
}

// ── Premium route: `<model>:trusted` ──
// Only hosts the operator has vetted (identity-checked through Stripe Connect, signed a no-logging agreement,
// long uptime and clean benchmark history; flagged with POST /admin/nodes/:id/trust). Buyers pay double, hosts
// keep 70% of it: 1.4x the normal per-token price, so the best hosts earn 1.75x more and the network 3x more.
export const TRUSTED_SUFFIX = ":trusted";
export const TRUSTED_PRICE_MULTIPLIER = 2;
export const TRUSTED_HOST_SHARE = 0.7;

/** Split a requested model id into the model hosts serve and the route. */
export function parseModelRoute(requested: string): { model: string; trusted: boolean } {
  const trusted = requested.endsWith(TRUSTED_SUFFIX) && requested.length > TRUSTED_SUFFIX.length;
  return { model: trusted ? requested.slice(0, -TRUSTED_SUFFIX.length) : requested, trusted };
}

// ── Batch API: half price for work that may wait up to 24 h ──
// It runs only on idle hosts, so it is revenue from hours that would otherwise earn nothing.
export const BATCH_PRICE_MULTIPLIER = 0.5;

/** The price a buyer pays and the share a host keeps, for one route. */
export function routePrice(base: ModelPrice, route: { trusted: boolean; batch: boolean }): { price: ModelPrice; hostShare: number } {
  let factor = 1;
  if (route.trusted) factor *= TRUSTED_PRICE_MULTIPLIER;
  if (route.batch) factor *= BATCH_PRICE_MULTIPLIER;
  return { price: factor === 1 ? base : scalePrice(base, factor), hostShare: route.trusted ? TRUSTED_HOST_SHARE : HOST_PAYOUT_SHARE };
}

export interface Charge {
  /** What the buyer pays for this ledger row. */
  costMicrocents: number;
  /** What the host earns for this ledger row. */
  payoutMicrocents: number;
}

/**
 * Price one attempt. The buyer pays the prompt once per request (`billPrompt` only on the first
 * attempt); a failover host is still paid for re-processing the prompt — the network absorbs it.
 */
export function priceAttempt(args: {
  price: ModelPrice;
  promptTokens: number;
  completionTokens: number;
  billPrompt: boolean;
  /** Share of the price the host keeps (default HOST_PAYOUT_SHARE). */
  hostShare?: number;
}): Charge {
  const { price, promptTokens, completionTokens, billPrompt, hostShare = HOST_PAYOUT_SHARE } = args;
  const prompt = promptTokens * price.promptMicrocentsPerToken;
  const completion = completionTokens * price.completionMicrocentsPerToken;
  return {
    costMicrocents: (billPrompt ? prompt : 0) + completion,
    payoutMicrocents: Math.floor((prompt + completion) * hostShare),
  };
}

/** A buyer's balance. `promoMicrocents` is the part of it that is free starter credit (never more than the balance). */
export interface CreditBalance {
  balanceMicrocents: number;
  promoMicrocents: number;
}

/** What paid for one debit: starter credit first, then credit the buyer bought; the rest is overdraft. */
export interface DebitFunding {
  promoMicrocents: number;
  paidMicrocents: number;
  unfundedMicrocents: number;
}

/**
 * Split a debit against the balance it was taken from. Starter credit is spent first so bought credit
 * lasts longer. A balance can go negative because a request is only checked before it starts; that
 * overdraft is unfunded, so like starter credit it never turns into a host payout.
 */
export function splitDebit(before: CreditBalance, amountMicrocents: number): DebitFunding {
  const amount = Math.max(0, amountMicrocents);
  const promo = Math.min(Math.max(0, before.promoMicrocents), amount);
  const paidAvailable = Math.max(0, before.balanceMicrocents - Math.max(0, before.promoMicrocents));
  const paid = Math.min(paidAvailable, amount - promo);
  return { promoMicrocents: promo, paidMicrocents: paid, unfundedMicrocents: amount - promo - paid };
}

/**
 * Host payout for one attempt, limited to the share the buyer paid for with real money. Free starter
 * credit and overdraft are not paid out: otherwise one person could sign up many accounts, send each
 * $1.00 of starter credit to a host machine they own, and withdraw 80% of it as cash.
 */
export const payableMicrocents = (payoutMicrocents: number, paidShare: number) =>
  Math.floor(payoutMicrocents * Math.min(1, Math.max(0, paidShare)));

export const microcentsToUsd = (m: number) => m / MICROCENTS_PER_USD;

/**
 * "$1.50", or up to 6 decimals below one cent ("$0.0012", "$0.000008") so a host sees a few served
 * tokens show up instead of "$0.00". Sub-cent amounts are rounded in integer millionths of a dollar
 * (no float noise) and keep at least 4 decimals. A non-zero amount never prints as zero.
 */
export function formatUsd(microcents: number): string {
  if (microcents === 0) return "$0.00";
  const sign = microcents < 0 ? "-" : "";
  const millionths = Math.round(Math.abs(microcents) / (MICROCENTS_PER_USD / 1_000_000));
  if (millionths >= 10_000) return `$${microcentsToUsd(microcents).toFixed(2)}`;
  if (millionths === 0) return `${sign ? ">" : "<"}$${sign}0.000001`;
  const digits = (millionths / 1_000_000).toFixed(6).replace(/(\.\d{4}\d*?)0+$/, "$1");
  return `$${sign}${digits}`;
}

/** "$0.06": USD per 1M tokens for a per-token µ¢ price (exact: prices are whole µ¢, i.e. whole cents per 1M). */
export const perMillionUsd = (microcentsPerToken: number) => `$${(microcentsPerToken / 100).toFixed(2)}`;

/** "$0.06 / 1M" style label for a per-token µ¢ price. */
export const perMillionLabel = (microcentsPerToken: number) => `${perMillionUsd(microcentsPerToken)} / 1M`;
