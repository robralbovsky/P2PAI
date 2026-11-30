// Prepaid credit packs. Safe for the browser: it holds no Stripe ids. The server maps a pack id to
// its Stripe Price (STRIPE_PRICE_<id>) and never trusts an amount sent by the client. A pack whose
// price env var is unset is simply not offered, so packs can be switched on from Stripe + env alone.
// Also imported by orchestrator/test (no server-only / Next imports here).
//
// Why larger packs: Stripe's card fee is ~2.9% + 30c per charge, and the network keeps 20% of usage.
// On a $5 pack the fee eats ~45% of that margin; on $25 ~21%; on $100 ~17%. Fewer, larger payments
// are the cheapest margin there is, so $25 is the highlighted default.

export const CREDIT_PACKS = {
  "5": { id: "5", cents: 500, label: "$5", priceEnv: "STRIPE_PRICE_5", featured: false },
  "10": { id: "10", cents: 1000, label: "$10", priceEnv: "STRIPE_PRICE_10", featured: false },
  "25": { id: "25", cents: 2500, label: "$25", priceEnv: "STRIPE_PRICE_25", featured: true },
  "50": { id: "50", cents: 5000, label: "$50", priceEnv: "STRIPE_PRICE_50", featured: false },
  "100": { id: "100", cents: 10000, label: "$100", priceEnv: "STRIPE_PRICE_100", featured: false },
} as const;

export type PackId = keyof typeof CREDIT_PACKS;
export type CreditPack = (typeof CREDIT_PACKS)[PackId];
export const PACK_IDS = Object.keys(CREDIT_PACKS) as PackId[];

export const isPackId = (v: unknown): v is PackId => typeof v === "string" && Object.hasOwn(CREDIT_PACKS, v);

/** Credit amounts (in cents) that a webhook may grant. Anything else is not one of our sessions. */
export const PACK_CENTS: ReadonlySet<number> = new Set(PACK_IDS.map((id) => CREDIT_PACKS[id].cents));
