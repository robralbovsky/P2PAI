// Network pricing. All money is integer micro-cents (1 USD = 100 cents = 100,000,000 µ¢),
// so per-token prices stay integral and sums never accumulate float error.
//   price per token in µ¢  ==  price per 1M tokens in cents
// e.g. 6 µ¢/token = 6¢ per 1M tokens = $0.06 / 1M.

export const MICROCENTS_PER_USD = 100_000_000;
/** Share of the buyer price paid to the host that did the work. */
export const HOST_PAYOUT_SHARE = 0.8;
/** Free credits every new account starts with ($1.00). Granted by supabase/migrations/003_starter_credits.sql. */
export const STARTER_CREDIT_MICROCENTS = 100_000_000;

export interface PriceTier {
  name: "small" | "medium" | "large";
  /** Upper bound on model weight size for this tier (bytes). */
  maxBytes: number;
  promptMicrocentsPerToken: number;
  completionMicrocentsPerToken: number;
}

export const PRICE_TIERS: PriceTier[] = [
  { name: "small", maxBytes: 5e9, promptMicrocentsPerToken: 2, completionMicrocentsPerToken: 6 }, // ≤ ~8B @ 4-bit
  { name: "medium", maxBytes: 20e9, promptMicrocentsPerToken: 8, completionMicrocentsPerToken: 24 }, // ≤ ~32B
  { name: "large", maxBytes: Infinity, promptMicrocentsPerToken: 20, completionMicrocentsPerToken: 60 },
];

/** Unknown size (e.g. MLX over HTTP) is billed as medium. */
export function tierFor(sizeBytes: number | null | undefined): PriceTier {
  if (!sizeBytes) return PRICE_TIERS[1]!;
  return PRICE_TIERS.find((t) => sizeBytes <= t.maxBytes) ?? PRICE_TIERS[PRICE_TIERS.length - 1]!;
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
  tier: PriceTier;
  promptTokens: number;
  completionTokens: number;
  billPrompt: boolean;
}): Charge {
  const { tier, promptTokens, completionTokens, billPrompt } = args;
  const prompt = promptTokens * tier.promptMicrocentsPerToken;
  const completion = completionTokens * tier.completionMicrocentsPerToken;
  return {
    costMicrocents: (billPrompt ? prompt : 0) + completion,
    payoutMicrocents: Math.floor((prompt + completion) * HOST_PAYOUT_SHARE),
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

export function formatUsd(microcents: number): string {
  const usd = microcentsToUsd(microcents);
  if (usd === 0) return "$0.00";
  if (Math.abs(usd) < 0.01) return `$${usd.toFixed(6)}`;
  return `$${usd.toFixed(2)}`;
}

/** "$0.06 / 1M" style label for a per-token µ¢ price. */
export const perMillionLabel = (microcentsPerToken: number) => `$${(microcentsPerToken / 100).toFixed(2)} / 1M`;
