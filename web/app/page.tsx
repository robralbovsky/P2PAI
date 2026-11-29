// Landing: both sides of the marketplace, live network stats, pricing.
import Link from "next/link";
import { PRICE_TIERS, HOST_PAYOUT_SHARE, perMillionLabel } from "@p2pai/shared/pricing";
import { Card, Stat } from "@/components/ui";
import { ORCHESTRATOR_URL } from "@/lib/env";
import { getHealth } from "@/lib/orchestrator";

export const dynamic = "force-dynamic";

export default async function Home() {
  const health = await getHealth();
  return (
    <div className="space-y-16">
      <section className="pt-6">
        <p className="font-mono text-xs uppercase tracking-widest text-emerald-400">peer-to-peer inference</p>
        <h1 className="mt-3 max-w-3xl text-4xl font-semibold tracking-tight sm:text-5xl">
          Idle Macs and PCs, serving open-weight LLMs through one OpenAI-compatible API.
        </h1>
        <p className="mt-4 max-w-2xl text-lg text-zinc-400">
          Hosts earn from hardware that would otherwise sleep. Developers get a drop-in <code className="font-mono text-zinc-300">/v1/chat/completions</code>{" "}
          at a fraction of cloud prices.
        </p>
      </section>

      <section className="grid gap-6 md:grid-cols-2">
        <Card className="p-6">
          <div className="text-sm font-medium text-emerald-400">For hosts</div>
          <h2 className="mt-1 text-xl font-semibold">Earn with your idle Mac or PC</h2>
          <ul className="mt-4 space-y-2 text-sm text-zinc-400">
            <li>• One command connects your machine: no open ports, works behind any home router.</li>
            <li>• Serves only when you are away, pauses on battery, your models stay local.</li>
            <li>• Every token you generate is metered; you keep {Math.round(HOST_PAYOUT_SHARE * 100)}% of what buyers pay.</li>
          </ul>
          <Link href="/login?next=/host" className="mt-6 inline-block rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-emerald-400">
            Start hosting →
          </Link>
        </Card>
        <Card className="p-6">
          <div className="text-sm font-medium text-sky-400">For developers</div>
          <h2 className="mt-1 text-xl font-semibold">Ultra-cheap OpenAI-compatible API</h2>
          <ul className="mt-4 space-y-2 text-sm text-zinc-400">
            <li>• Same request and streaming format as OpenAI: change the base URL and key, done.</li>
            <li>• Automatic failover mid-stream if a host disconnects.</li>
            <li>• Pay per token, with usage reported on every response.</li>
          </ul>
          <Link href="/login?next=/buyer" className="mt-6 inline-block rounded-md border border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-100 hover:bg-zinc-800">
            Get an API key →
          </Link>
        </Card>
      </section>

      <section>
        <h2 className="mb-4 text-lg font-semibold">Network right now</h2>
        <div className="grid gap-4 sm:grid-cols-3">
          <Stat label="Orchestrator" value={health ? "Online" : "Offline"} hint={ORCHESTRATOR_URL} />
          <Stat label="Hosts online" value={health?.nodesOnline ?? "–"} />
          <Stat label="Models available" value={health?.models.length ?? "–"} hint={health?.models.slice(0, 3).join(", ") || undefined} />
        </div>
      </section>

      <section>
        <h2 className="mb-4 text-lg font-semibold">Pricing</h2>
        <Card className="overflow-hidden">
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-800 text-left text-xs uppercase tracking-wider text-zinc-500">
              <tr>
                <th className="px-5 py-3 font-medium">Model size</th>
                <th className="px-5 py-3 font-medium">Input</th>
                <th className="px-5 py-3 font-medium">Output</th>
              </tr>
            </thead>
            <tbody>
              {PRICE_TIERS.map((t) => (
                <tr key={t.name} className="border-b border-zinc-800/60 last:border-0">
                  <td className="px-5 py-3 capitalize text-zinc-300">
                    {t.name} <span className="text-zinc-500">{Number.isFinite(t.maxBytes) ? `(≤ ${t.maxBytes / 1e9} GB weights)` : "(larger)"}</span>
                  </td>
                  <td className="px-5 py-3 font-mono text-zinc-300">{perMillionLabel(t.promptMicrocentsPerToken)}</td>
                  <td className="px-5 py-3 font-mono text-zinc-300">{perMillionLabel(t.completionMicrocentsPerToken)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </section>
    </div>
  );
}
