// Founding Host Beta settlement report (operator-only, read-only). Lists the first FOUNDING_HOST_SLOTS
// accounts with a verified machine, what the ledger already paid each of them, and the manual top-up owed
// so they keep 100% instead of the standard share. Writes nothing; pay or credit the amounts by hand.
//
//   npm run founding:payouts -w orchestrator -- [--since 2026-11-01] [--until 2026-12-01] [--json]
//
// --since is inclusive and --until exclusive, so consecutive monthly runs never count a row twice.
// Run it where DATABASE_URL points at Supabase (the orchestrator VM, or locally with the same .env);
// without DATABASE_URL it reads the local SQLite dev database.
import { parseArgs } from "node:util";
import { FOUNDING_HOST_SLOTS, HOST_PAYOUT_SHARE, TRUSTED_HOST_SHARE } from "@p2pai/shared/pricing";
import { config } from "../src/config";
import { createStore } from "../src/db";
import type { LedgerWindow } from "../src/db/store";
import { settleFoundingHosts, usdExact } from "./founding-settlement";

function parseDate(name: string, v: string | undefined): string | null {
  if (v === undefined) return null;
  const d = new Date(v);
  if (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(d.getTime())) {
    console.error(`--${name} must be an ISO date or date-time (e.g. 2026-11-01 or 2026-11-01T00:00:00Z), got '${v}'`);
    process.exit(2);
  }
  return d.toISOString();
}

const { values } = parseArgs({
  options: { since: { type: "string" }, until: { type: "string" }, json: { type: "boolean", default: false }, help: { type: "boolean", short: "h" } },
  strict: true,
});
if (values.help) {
  console.log("usage: founding-host-payouts.ts [--since <iso date>] [--until <iso date>] [--json]");
  process.exit(0);
}
const window: LedgerWindow = { since: parseDate("since", values.since), until: parseDate("until", values.until) };
if (window.since && window.until && window.since >= window.until) {
  console.error("--since must be before --until");
  process.exit(2);
}

const store = createStore(config);
try {
  await store.init();
  const hosts = await store.listFoundingHosts(FOUNDING_HOST_SLOTS);
  const totals = await store.hostPayoutTotals(
    hosts.map((h) => h.userId),
    window,
  );
  const rows = settleFoundingHosts(hosts, totals);
  const sum = (k: "ledgerPayoutMicrocents" | "owedMicrocents" | "grossMicrocents") => rows.reduce((t, r) => t + r[k], 0);
  const unknown = rows.reduce((t, r) => t + r.unknownRoutePaidAttempts, 0);

  if (values.json) {
    console.log(
      JSON.stringify(
        {
          database: store.kind,
          window,
          slots: FOUNDING_HOST_SLOTS,
          claimed: rows.length,
          rows,
          totals: { ledgerPayoutMicrocents: sum("ledgerPayoutMicrocents"), owedMicrocents: sum("owedMicrocents"), grossMicrocents: sum("grossMicrocents") },
          unknownRoutePaidAttempts: unknown,
        },
        null,
        2,
      ),
    );
  } else {
    const range = `${window.since ?? "beginning"} → ${window.until ?? "now"}`;
    console.log(`Founding Host Beta settlement · ${store.kind} · ${range}`);
    console.log(
      `${rows.length} / ${FOUNDING_HOST_SLOTS} slots claimed. Ledger pays ${Math.round(HOST_PAYOUT_SHARE * 100)}% (${Math.round(TRUSTED_HOST_SHARE * 100)}% on :trusted); owed = the rest, so founders keep 100%.\n`,
    );
    console.table(
      rows.map((r) => ({
        slot: r.slot,
        user_id: r.userId,
        claimed_at: r.claimedAt,
        paid_attempts: r.paidAttempts,
        ledger_paid_usd: usdExact(r.ledgerPayoutMicrocents),
        owed_usd: usdExact(r.owedMicrocents),
        owed_microcents: r.owedMicrocents,
        gross_usd: usdExact(r.grossMicrocents),
      })),
    );
    console.log(`Total ledger paid: $${usdExact(sum("ledgerPayoutMicrocents"))}`);
    console.log(`Total owed (manual 0% fee settlement): $${usdExact(sum("owedMicrocents"))}`);
    if (unknown > 0) {
      console.warn(`\nWarning: ${unknown} paid ledger row(s) have no request row, so their route is unknown; they were settled at the standard share.`);
    }
  }
} finally {
  await store.close();
}
