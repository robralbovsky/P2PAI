// Founding Host Beta settlement math. Operator-only: imported by founding-host-payouts.ts and its tests,
// never by orchestrator/src or web (test/founding.test.ts enforces that).
//
// The ledger pays every host the route's standard share of the gross price of its work (HOST_PAYOUT_SHARE,
// or TRUSTED_HOST_SHARE on `<model>:trusted`), limited to the part bought credit paid for. A founding host is
// promised 0% platform fee, i.e. the full gross of that same work, so the top-up owed for a route is
//   gross − payout  =  payout × (1 − share) / share.
// Starter credit, overdraft and self-served work already pay 0 in the ledger, so they add nothing here.
// Integer µ¢ with basis-point shares and BigInt division: exact, rounded down once per route per host.
import { HOST_PAYOUT_SHARE, MICROCENTS_PER_USD, TRUSTED_HOST_SHARE } from "@p2pai/shared/pricing";
import type { FoundingHostRecord, HostPayoutTotals } from "../src/db/store";

const BPS = 10_000n;

/** What the platform kept of a host's work, recovered from what the ledger paid at `hostShare`. */
export function platformFeeFromPayout(payoutMicrocents: number, hostShare: number): number {
  if (!Number.isSafeInteger(payoutMicrocents)) throw new Error(`payout must be an integer number of µ¢, got ${payoutMicrocents}`);
  const shareBps = BigInt(Math.round(hostShare * 10_000));
  if (payoutMicrocents <= 0 || shareBps <= 0n || shareBps >= BPS) return 0;
  return Number((BigInt(payoutMicrocents) * (BPS - shareBps)) / shareBps);
}

export interface FoundingSettlementRow {
  slot: number;
  userId: string;
  claimedAt: string;
  paidAttempts: number;
  /** Already paid by the ledger (standard + trusted routes). */
  ledgerPayoutMicrocents: number;
  /** The manual 0%-fee top-up owed on top of the ledger. */
  owedMicrocents: number;
  /** ledger + owed: 100% of the bought-credit value of the host's work. */
  grossMicrocents: number;
  unknownRoutePaidAttempts: number;
}

/** One row per founding host in slot order, including hosts that earned nothing. */
export function settleFoundingHosts(hosts: FoundingHostRecord[], totals: HostPayoutTotals[]): FoundingSettlementRow[] {
  const byUser = new Map(totals.map((t) => [t.userId, t]));
  return hosts.map((h, i) => {
    const t = byUser.get(h.userId);
    const standard = t?.standardPayoutMicrocents ?? 0;
    const trusted = t?.trustedPayoutMicrocents ?? 0;
    const owed = platformFeeFromPayout(standard, HOST_PAYOUT_SHARE) + platformFeeFromPayout(trusted, TRUSTED_HOST_SHARE);
    return {
      slot: i + 1,
      userId: h.userId,
      claimedAt: h.claimedAt,
      paidAttempts: t?.paidAttempts ?? 0,
      ledgerPayoutMicrocents: standard + trusted,
      owedMicrocents: owed,
      grossMicrocents: standard + trusted + owed,
      unknownRoutePaidAttempts: t?.unknownRoutePaidAttempts ?? 0,
    };
  });
}

/** Exact USD string for integer µ¢ (8 decimals, no float rounding): 12_345_678 → "0.12345678". */
export function usdExact(microcents: number): string {
  const m = BigInt(microcents);
  const neg = m < 0n;
  const abs = neg ? -m : m;
  const per = BigInt(MICROCENTS_PER_USD);
  return `${neg ? "-" : ""}${abs / per}.${(abs % per).toString().padStart(8, "0")}`;
}
