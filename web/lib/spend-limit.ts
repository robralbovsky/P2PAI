// Parse the "spend limit ($)" field of an API key. Pure, so orchestrator/test can unit-test it.
// Empty means "no limit"; otherwise whole cents from $0.01 to $100,000, stored as micro-cents.

export const MAX_KEY_LIMIT_USD = 100_000;

export function parseSpendLimit(raw: unknown): { ok: true; microcents: number | null } | { ok: false; error: string } {
  const text = typeof raw === "string" ? raw.trim().replace(/^\$/, "").replace(/,/g, "") : "";
  if (text === "") return { ok: true, microcents: null };
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, error: "Spend limit must be a dollar amount like 5 or 12.50" };
  const cents = Math.round(Number(text) * 100);
  if (cents < 1 || cents > MAX_KEY_LIMIT_USD * 100) return { ok: false, error: `Spend limit must be between $0.01 and $${MAX_KEY_LIMIT_USD.toLocaleString("en-US")}` };
  return { ok: true, microcents: cents * 1_000_000 };
}
