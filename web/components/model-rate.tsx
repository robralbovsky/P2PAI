// Per-model rate display shared by /pricing and /buyer (server-safe). Rates come from lib/model-rates.ts.
import { TRUSTED_PRICE_MULTIPLIER, perMillionUsd } from "@p2pai/shared/pricing";
import type { ModelRate } from "@/lib/model-rates";
import { Badge } from "./ui";

export function TierBadge({ rate }: { rate: ModelRate }) {
  const label = rate.tier === null ? "unpriced" : rate.tier === "custom" ? "custom price" : rate.tier;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge tone={rate.tier === "custom" ? "amber" : "zinc"} title={rate.tier === "custom" ? "This model has its own price, not its size tier" : undefined}>
        {label}
      </Badge>
      {rate.trusted ? (
        <Badge tone="green" title={`Vetted hosts only, ${TRUSTED_PRICE_MULTIPLIER}x the price`}>
          trusted
        </Badge>
      ) : null}
    </span>
  );
}

/** "$0.02 in · $0.06 out / 1M" */
export function RateLine({ rate }: { rate: ModelRate }) {
  if (!rate.price) return <span className="text-xs text-zinc-500">price unavailable</span>;
  return (
    <span className="font-mono text-xs tabular-nums text-zinc-400">
      {perMillionUsd(rate.price.promptMicrocentsPerToken)} in · {perMillionUsd(rate.price.completionMicrocentsPerToken)} out
      <span className="text-zinc-500"> / 1M</span>
    </span>
  );
}
