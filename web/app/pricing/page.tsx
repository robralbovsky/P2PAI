// Public pricing: the size-tier rate card, live per-model rates from /v1/models, and the billing rules. Every number
// comes from @p2pai/shared/pricing (the module the orchestrator bills with) or from the live catalog, never typed here.
import Link from "next/link";
import type { ReactNode } from "react";
import {
  BATCH_PRICE_MULTIPLIER,
  FOUNDING_HOST_SLOTS,
  HOST_PAYOUT_SHARE,
  PRICE_TIERS,
  TRUSTED_HOST_SHARE,
  TRUSTED_PRICE_MULTIPLIER,
  TRUSTED_SUFFIX,
  formatUsd,
  perMillionUsd,
  type PriceTier,
} from "@p2pai/shared/pricing";
import { TierBadge } from "@/components/model-rate";
import { Card, Empty, td, th } from "@/components/ui";
import { modelRates, type ModelRate } from "@/lib/model-rates";
import { getModels } from "@/lib/orchestrator";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Pricing · VRAMGrid",
  description: "Per-token prices for open-weight LLMs on VRAMGrid: rates by model size, live per-model rates, and how billing works.",
};

const pct = (share: number) => `${Math.round(share * 100)}%`;
const weightLabel = (t: PriceTier, i: number) =>
  Number.isFinite(t.maxBytes) ? `≤ ${t.maxBytes / 1e9} GB weights` : i > 0 ? `> ${PRICE_TIERS[i - 1]!.maxBytes / 1e9} GB weights` : "any size";

export default async function PricingPage() {
  const models = await getModels();
  const rates = models ? modelRates(models) : null;

  return (
    <div className="mx-auto max-w-4xl space-y-14 pb-10">
      <header>
        <p className="font-mono text-xs uppercase tracking-widest text-sky-400">pricing</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Pay per token. Nothing else.</h1>
        <p className="mt-3 text-zinc-400">
          Prices are per 1M tokens and depend on the size of the model&apos;s weights. You pay from a prepaid balance: no subscription, no monthly
          minimum, and new accounts start with free credit.
        </p>
      </header>

      <Section id="rates" title="Rate card" subtitle="Per 1M tokens, by model size. Input is the prompt, output is what the model generates.">
        <Card className="overflow-x-auto">
          <table className="w-full">
            <thead className="border-b border-zinc-800">
              <tr>
                <th className={th}>Tier</th>
                <th className={th}>Model size</th>
                <th className={`${th} text-right`}>Input ($ / 1M tokens)</th>
                <th className={`${th} text-right`}>Output ($ / 1M tokens)</th>
              </tr>
            </thead>
            <tbody>
              {PRICE_TIERS.map((t, i) => (
                <tr key={t.name} className="border-b border-zinc-800/60 last:border-0">
                  <td className={`${td} font-medium capitalize text-zinc-100`}>{t.name}</td>
                  <td className={`${td} text-zinc-400`}>
                    {t.paramsHint} <span className="text-zinc-500">({weightLabel(t, i)})</span>
                  </td>
                  <td className={`${td} text-right font-mono tabular-nums`}>{perMillionUsd(t.promptMicrocentsPerToken)}</td>
                  <td className={`${td} text-right font-mono tabular-nums`}>{perMillionUsd(t.completionMicrocentsPerToken)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <ul className="mt-4 space-y-1.5 text-sm text-zinc-500">
          <li>
            <b className="font-medium text-zinc-300">Batch API: {pct(1 - BATCH_PRICE_MULTIPLIER)} off.</b> Upload a JSONL file to{" "}
            <Code>/v1/batches</Code>; it runs on idle hosts with results within 24 h.
          </li>
          <li>
            <b className="font-medium text-zinc-300">
              Vetted hosts: <Code>{`<model>${TRUSTED_SUFFIX}`}</Code> at {TRUSTED_PRICE_MULTIPLIER}x the price.
            </b>{" "}
            Runs only on identity-checked hosts with a long clean record.
          </li>
          <li>A model whose weight size the network can&apos;t read is billed as medium. Some community models have their own price, listed below.</li>
        </ul>
      </Section>

      <Section id="models" title="Live grid models" subtitle="What the grid serves right now, from GET /v1/models. Refreshes on every visit.">
        <LiveModels rates={rates} />
        <p className="mt-3 text-sm text-zinc-500">
          The rate shown is the most any host charges for the model. A host serving smaller weights of it (a tighter quantization) bills its own
          tier, so a request can cost less, never more.
        </p>
      </Section>

      <Section id="billing" title="How billing works">
        <Card className="border-emerald-500/30 bg-emerald-500/5 p-5">
          <ul className="space-y-3 text-sm text-zinc-300">
            <Rule title="Billed on actual tokens only.">
              You pay for the prompt and completion tokens of each request, as metered by the network (the <Code>usage</Code> in every response). The
              prompt is billed once, even when another host takes over mid-answer.
            </Rule>
            <Rule title={`Failed or empty requests cost ${formatUsd(0)}.`}>
              A request that ends in an error is free, even if a host produced part of an answer first, and it pays hosts {formatUsd(0)}. A host that
              times out or drops before its first token earns nothing either. If you disconnect early, you pay for the tokens generated until then.
            </Rule>
            <Rule title="No monthly minimums.">
              Prepaid credit packs through Stripe Checkout, one-time payments. Cap any API key with a spend limit on the{" "}
              <Link href="/buyer" className="text-sky-400 hover:underline">
                API dashboard
              </Link>
              .
            </Rule>
            <Rule title={`Founding Hosts keep 100% (0% platform fee).`}>
              The first {FOUNDING_HOST_SLOTS} verified hosts keep 100% of what buyers pay for their tokens. Every other host keeps{" "}
              {pct(HOST_PAYOUT_SHARE)} ({pct(TRUSTED_HOST_SHARE)} on <Code>{TRUSTED_SUFFIX}</Code>). Free starter credit is never paid out to hosts.{" "}
              <Link href="/host" className="text-sky-400 hover:underline">
                Become a host
              </Link>
              .
            </Rule>
          </ul>
        </Card>
        <p className="mt-4 text-sm text-zinc-500">
          Ready to start?{" "}
          <Link href="/buyer" className="text-sky-400 hover:underline">
            Get an API key
          </Link>{" "}
          or read the{" "}
          <Link href="/docs" className="text-sky-400 hover:underline">
            API docs
          </Link>
          .
        </p>
      </Section>
    </div>
  );
}

function LiveModels({ rates }: { rates: ModelRate[] | null }) {
  if (rates === null) {
    return (
      <Card>
        <Empty>The live catalog is unavailable right now. Every model is billed at its tier in the rate card above unless it has its own price.</Empty>
      </Card>
    );
  }
  if (rates.length === 0) {
    return (
      <Card>
        <Empty>No hosts are serving models right now. Check back soon, or connect one.</Empty>
      </Card>
    );
  }
  return (
    <Card className="overflow-x-auto">
      <table className="w-full">
        <thead className="border-b border-zinc-800">
          <tr>
            <th className={th}>Model</th>
            <th className={th}>Tier</th>
            <th className={`${th} text-right`}>Input ($ / 1M)</th>
            <th className={`${th} text-right`}>Output ($ / 1M)</th>
            <th className={`${th} text-right`}>Hosts</th>
          </tr>
        </thead>
        <tbody>
          {rates.map((r) => (
            <tr key={r.id} className="border-b border-zinc-800/60 last:border-0">
              <td className={`${td} font-mono text-xs text-zinc-200`}>{r.id}</td>
              <td className={td}>
                <TierBadge rate={r} />
              </td>
              <td className={`${td} text-right font-mono tabular-nums`}>{r.price ? perMillionUsd(r.price.promptMicrocentsPerToken) : "—"}</td>
              <td className={`${td} text-right font-mono tabular-nums`}>{r.price ? perMillionUsd(r.price.completionMicrocentsPerToken) : "—"}</td>
              <td className={`${td} text-right tabular-nums text-zinc-500`}>
                {r.availableHosts}/{r.hosts}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function Section({ id, title, subtitle, children }: { id: string; title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
      {subtitle ? <p className="mt-1 text-sm text-zinc-500">{subtitle}</p> : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Rule({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden className="mt-0.5 text-emerald-400">
        ✓
      </span>
      <span>
        <b className="font-semibold text-zinc-100">{title}</b> <span className="text-zinc-400">{children}</span>
      </span>
    </li>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="break-words rounded bg-zinc-900 px-1 py-0.5 font-mono text-[13px] text-zinc-200">{children}</code>;
}
