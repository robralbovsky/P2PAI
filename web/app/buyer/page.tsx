// /buyer. Signed out: the public API overview for developers (buyer-info.tsx): value, quickstart, pricing, FAQ, so
// referral links and search results land on something useful before sign-up. Signed in: the API Key Dashboard (credit
// balance + Stripe credit packs, keys, network models, recent requests and spend, curl playground).
import type { Metadata } from "next";
import { STARTER_CREDIT_MICROCENTS, formatUsd } from "@p2pai/shared/pricing";
import Link from "next/link";
import { AutoRefresh, SnippetTabs } from "@/components/client";
import { RateLine } from "@/components/model-rate";
import { Badge, Card, Empty, Notice, SectionTitle, Stat, fmtInt, td, th, timeAgo } from "@/components/ui";
import { ORCHESTRATOR_URL, PUBLIC_API_URL, SITE_URL } from "@/lib/env";
import { modelRates } from "@/lib/model-rates";
import { getModels } from "@/lib/orchestrator";
import { curlUnix, curlWindowsCmd, nodeSdk, pythonSdk } from "@/lib/snippets";
import { availablePacks } from "@/lib/stripe";
import { createClient, currentUser } from "@/lib/supabase/server";
import { BuyCreditsPanel } from "./buy-credits-panel";
import { BUYER_DESCRIPTION, BUYER_TITLE, PublicBuyerPage } from "./buyer-info";
import { CreateKeyPanel } from "./create-key-panel";
import { KeyLimitForm } from "./key-limit-form";
import { RevokeKeyForm } from "./revoke-key-form";

export const dynamic = "force-dynamic";
// The signed-in dashboard shares this URL; crawlers and link previews only ever see the public overview.
export const metadata: Metadata = {
  title: `${BUYER_TITLE} · VRAMGrid`,
  description: BUYER_DESCRIPTION,
  alternates: { canonical: "/buyer" },
  openGraph: { type: "website", siteName: "VRAMGrid", locale: "en_US", url: "/buyer", title: BUYER_TITLE, description: BUYER_DESCRIPTION },
  twitter: { card: "summary_large_image", title: BUYER_TITLE, description: BUYER_DESCRIPTION },
};

type SearchParams = Promise<{ checkout?: string | string[] }>;

export default async function BuyerPage({ searchParams }: { searchParams: SearchParams }) {
  // Only the overview is public: account data is queried for a signed-in user only, and under RLS.
  const user = await currentUser();
  if (user) return <BuyerDashboard searchParams={searchParams} />;
  const models = await getModels();
  return <PublicBuyerPage apiUrl={PUBLIC_API_URL} siteUrl={SITE_URL.origin} rates={models ? modelRates(models) : null} packs={availablePacks()} />;
}

interface KeyRow {
  id: string;
  key_prefix: string;
  label: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  spend_limit_microcents: number | string | null;
  spent_microcents: number | string;
}
interface RequestRow {
  id: string;
  api_key_id: string | null;
  model: string;
  status: string;
  attempts: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_microcents: number;
  error: string | null;
  created_at: string;
}

const statusTone = (s: string) => (s === "completed" ? "green" : s === "running" ? "amber" : s === "client_closed" ? "zinc" : "red");

async function BuyerDashboard({ searchParams }: { searchParams: SearchParams }) {
  const supabase = await createClient();
  const checkout = (await searchParams).checkout;
  const [balanceRes, keysRes, recentRes, monthRes, models] = await Promise.all([
    supabase.from("credit_balances").select("balance_microcents").maybeSingle(),
    supabase.from("api_keys").select("id, key_prefix, label, created_at, revoked_at, last_used_at, spend_limit_microcents, spent_microcents").order("created_at", { ascending: false }),
    supabase
      .from("requests")
      .select("id, api_key_id, model, status, attempts, prompt_tokens, completion_tokens, cost_microcents, error, created_at")
      .order("created_at", { ascending: false })
      .limit(25),
    // Summed in SQL (008_api_hardening.sql): the Data API returns at most 1000 rows, so summing rows here undercounts.
    supabase.from("buyer_usage_30d").select("requests, tokens, cost_microcents").maybeSingle(),
    getModels(),
  ]);
  const error = keysRes.error ?? recentRes.error;
  const balance = Number((balanceRes.data as { balance_microcents: number } | null)?.balance_microcents ?? 0);
  const keys = (keysRes.data ?? []) as KeyRow[];
  const recent = (recentRes.data ?? []) as RequestRow[];
  const keyLabel = new Map(keys.map((k) => [k.id, k.label]));
  const month = monthRes.data as { requests: number | string; tokens: number | string; cost_microcents: number | string } | null;
  const totals = { requests: Number(month?.requests ?? 0), tokens: Number(month?.tokens ?? 0), cost: Number(month?.cost_microcents ?? 0) };
  const activeKeys = keys.filter((k) => !k.revoked_at).length;
  const sampleModel = models?.find((m) => (m.p2p?.available_hosts ?? 1) > 0)?.id ?? models?.[0]?.id ?? "llama3.2:3b";

  const tabs = [
    { label: "macOS / Linux", code: curlUnix(ORCHESTRATOR_URL, sampleModel) },
    {
      label: "Windows (cmd)",
      code: curlWindowsCmd(ORCHESTRATOR_URL, sampleModel),
      hint: "Paste into Command Prompt. In PowerShell, run `cmd` first (PowerShell mangles the escaped quotes).",
    },
    { label: "Python (openai SDK)", code: pythonSdk(ORCHESTRATOR_URL, sampleModel), hint: "pip install openai, then set P2P_API_KEY." },
    { label: "Node.js (openai SDK)", code: nodeSdk(ORCHESTRATOR_URL, sampleModel), hint: "npm install openai, set P2P_API_KEY, run as an ES module (.mjs)." },
  ];

  return (
    <div className="space-y-10">
      <AutoRefresh ms={15_000} />
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">API dashboard</h1>
        <p className="mt-1 text-sm text-zinc-500">
          OpenAI-compatible endpoint: <code className="font-mono text-zinc-300">{ORCHESTRATOR_URL}/v1</code> ·{" "}
          <Link href="/docs" className="text-sky-400 hover:underline">
            API docs
          </Link>{" "}
          ·{" "}
          <Link href="/pricing" className="text-sky-400 hover:underline">
            Pricing
          </Link>
        </p>
      </div>

      {checkout === "success" ? (
        <Notice tone="green">
          Payment received, thank you. Your credits appear here as soon as Stripe confirms the payment (usually a few seconds).
        </Notice>
      ) : checkout === "cancelled" ? (
        <Notice tone="amber">Checkout cancelled. You were not charged.</Notice>
      ) : null}

      {keys.length === 0 && recent.length === 0 && !error ? (
        <Notice tone="green">
          Welcome! Your account includes {formatUsd(STARTER_CREDIT_MICROCENTS)} in free starter credits. Create an API key below and send
          your first request with the snippet further down.
        </Notice>
      ) : null}

      {error ? <Notice tone="red">Could not load your data: {error.message}. Has supabase/migrations/001_init.sql been applied?</Notice> : null}
      {balanceRes.error ? (
        <Notice tone="red">Could not load your credit balance: {balanceRes.error.message}. Has supabase/migrations/002_stripe_credits.sql been applied?</Notice>
      ) : null}
      {monthRes.error ? (
        <Notice tone="red">Could not load your 30-day usage: {monthRes.error.message}. Has supabase/migrations/008_api_hardening.sql been applied?</Notice>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Credit balance" value={formatUsd(balance)} hint="prepaid" />
        <Stat label="Active keys" value={activeKeys} />
        <Stat label="Requests (30d)" value={monthRes.error ? "—" : fmtInt(totals.requests)} />
        <Stat label="Tokens (30d)" value={monthRes.error ? "—" : fmtInt(totals.tokens)} />
        <Stat label="Spend (30d)" value={monthRes.error ? "—" : formatUsd(totals.cost)} hint="failed requests are free" />
      </div>

      <section>
        <SectionTitle title="Buy credits" subtitle="Prepaid packs, paid with Stripe Checkout. One-time payment, no subscription." />
        <BuyCreditsPanel packs={availablePacks()} />
      </section>

      <section>
        <SectionTitle title="API keys" subtitle="Keys are shown once at creation and stored only as a SHA-256 hash." />
        <div className="space-y-4">
          <CreateKeyPanel />
          <Card className="overflow-x-auto">
            {keys.length === 0 ? (
              <Empty>No keys yet. Create one to start spending your free starter credits.</Empty>
            ) : (
              <table className="w-full">
                <thead className="border-b border-zinc-800">
                  <tr>
                    <th className={th}>Name</th>
                    <th className={th}>Key</th>
                    <th className={th}>Created</th>
                    <th className={th}>Last used</th>
                    <th className={th}>Spent</th>
                    <th className={th}>Spend limit</th>
                    <th className={th}>Status</th>
                    <th className={th} />
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.id} className="border-b border-zinc-800/60 last:border-0">
                      <td className={td}>{k.label}</td>
                      <td className={`${td} font-mono text-xs`}>{k.key_prefix}…</td>
                      <td className={`${td} text-zinc-500`}>{timeAgo(k.created_at)}</td>
                      <td className={`${td} text-zinc-500`}>{timeAgo(k.last_used_at)}</td>
                      <td className={`${td} tabular-nums`}>{formatUsd(Number(k.spent_microcents ?? 0))}</td>
                      <td className={td}>
                        {k.revoked_at ? (
                          <span className="text-zinc-500">{k.spend_limit_microcents == null ? "none" : formatUsd(Number(k.spend_limit_microcents))}</span>
                        ) : (
                          <KeyLimitForm id={k.id} limitUsd={k.spend_limit_microcents == null ? "" : (Number(k.spend_limit_microcents) / 100_000_000).toFixed(2)} />
                        )}
                      </td>
                      <td className={td}>{k.revoked_at ? <Badge tone="red">revoked</Badge> : <Badge tone="green">active</Badge>}</td>
                      <td className={`${td} text-right`}>
                        {!k.revoked_at ? <RevokeKeyForm id={k.id} label={k.label} /> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </div>
      </section>

      <section className="grid gap-6 lg:grid-cols-3">
        <div>
          <SectionTitle title="Models on the network" subtitle="Live from /v1/models, with the rate you are billed" />
          <Card>
            {models === null ? (
              <Empty>Orchestrator unreachable at {ORCHESTRATOR_URL}.</Empty>
            ) : models.length === 0 ? (
              <Empty>No hosts connected right now.</Empty>
            ) : (
              <ul className="divide-y divide-zinc-800/60">
                {modelRates(models).map((r) => (
                  <li key={r.id} className="flex items-start justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="break-all font-mono text-sm text-zinc-200">{r.id}</div>
                      <div className="mt-1">
                        <RateLine rate={r} />
                      </div>
                    </div>
                    <Badge tone={r.availableHosts > 0 ? "green" : "amber"}>
                      {r.availableHosts}/{r.hosts} hosts
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <p className="mt-2 text-xs text-zinc-500">
            Input · output per 1M tokens. Failed requests are free.{" "}
            <Link href="/pricing" className="text-sky-400 hover:underline">
              Full pricing
            </Link>
          </p>
        </div>
        <div className="space-y-4 lg:col-span-2">
          <SectionTitle title="Playground" subtitle="Put one of your keys in P2P_API_KEY, then paste. Pick your OS: cmd needs different quoting." />
          <SnippetTabs tabs={tabs} />
        </div>
      </section>

      <section>
        <SectionTitle title="Recent requests" subtitle="Last 25. Tokens are as metered by the orchestrator." />
        <Card className="overflow-x-auto">
          {recent.length === 0 ? (
            <Empty>No requests yet. Try the curl snippet above.</Empty>
          ) : (
            <table className="w-full">
              <thead className="border-b border-zinc-800">
                <tr>
                  <th className={th}>When</th>
                  <th className={th}>Model</th>
                  <th className={th}>Key</th>
                  <th className={th}>Status</th>
                  <th className={`${th} text-right`}>Prompt</th>
                  <th className={`${th} text-right`}>Completion</th>
                  <th className={`${th} text-right`}>Cost</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((r) => (
                  <tr key={r.id} className="border-b border-zinc-800/60 last:border-0">
                    <td className={`${td} whitespace-nowrap text-zinc-500`} title={r.id}>
                      {timeAgo(r.created_at)}
                    </td>
                    <td className={`${td} font-mono text-xs`}>{r.model}</td>
                    <td className={`${td} text-zinc-500`}>{(r.api_key_id && keyLabel.get(r.api_key_id)) ?? "—"}</td>
                    <td className={td}>
                      <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                      {r.attempts > 1 ? <span className="ml-1.5 text-xs text-zinc-500">{r.attempts} hosts</span> : null}
                      {r.error ? <div className="mt-1 max-w-64 truncate text-xs text-red-400/80" title={r.error}>{r.error}</div> : null}
                    </td>
                    <td className={`${td} text-right tabular-nums`}>{fmtInt(r.prompt_tokens)}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtInt(r.completion_tokens)}</td>
                    <td className={`${td} text-right tabular-nums`}>{formatUsd(Number(r.cost_microcents))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </section>
    </div>
  );
}
