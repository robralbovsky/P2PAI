// /buyer signed out: the public API overview for developers (value, quickstart, pricing, FAQ), so a referral link or a
// search result lands on something useful before sign-up. Every number comes from @p2pai/shared (what the orchestrator
// bills with), lib/credit-packs.ts (what Stripe sells), or the live catalog; every FAQ answer must stay true of the code
// and of /privacy. Bump PAGE_UPDATED["/buyer"] in lib/geo.ts when the text changes.
import Link from "next/link";
import type { ReactNode } from "react";
import { DEFAULT_BATCH_MAX_FILE_BYTES, DEFAULT_BATCH_MAX_REQUESTS, DEFAULT_BATCH_RETENTION_MS } from "@p2pai/shared/limits";
import {
  BATCH_PRICE_MULTIPLIER,
  MODEL_PRICES,
  PRICE_TIERS,
  STARTER_CREDIT_MICROCENTS,
  TRUSTED_HOST_SHARE,
  TRUSTED_PRICE_MULTIPLIER,
  TRUSTED_SUFFIX,
  formatUsd,
  perMillionUsd,
} from "@p2pai/shared/pricing";
import { SnippetTabs } from "@/components/client";
import { Code, FaqSection } from "@/components/geo";
import { GridStatusPill } from "@/components/grid-status";
import { RateLine, TierBadge } from "@/components/model-rate";
import { Badge, Card, Empty, td, th } from "@/components/ui";
import { CREDIT_PACKS, type PackId } from "@/lib/credit-packs";
import {
  BATCH_DISCOUNT_PCT,
  DEFAULT_MAX_CONCURRENT_PER_USER,
  DEFAULT_RATE_LIMIT_RPM,
  FALLBACK_MODEL_FAMILIES,
  type Faq,
  jsonLdString,
} from "@/lib/geo";
import type { ModelRate } from "@/lib/model-rates";
import { REF_COOKIE_MAX_AGE_S } from "@/lib/referral";
import { curlUnix, curlWindowsCmd, nodeSdk, pythonSdk } from "@/lib/snippets";

const STARTER = formatUsd(STARTER_CREDIT_MICROCENTS);
const SIGNUP_HREF = "/login?mode=signup&next=/buyer";
const MB = 1024 * 1024;
const pct = (share: number) => `${Math.round(share * 100)}%`;

export const BUYER_TITLE = "OpenAI-Compatible API for Open-Weight LLMs";
export const BUYER_DESCRIPTION = `Swap your OpenAI base_url and run open-weight models on verified community GPUs. Pay per token from ${perMillionUsd(PRICE_TIERS[0]!.promptMicrocentsPerToken)} per 1M input tokens, ${BATCH_DISCOUNT_PCT} off with the Batch API, ${STARTER} free credit to start.`;

const FAQS: readonly Faq[] = [
  {
    q: "How are hosts verified?",
    a: "Before a machine gets paid traffic it must pass benchmark jobs that look exactly like normal requests. The network times every job itself and compares the speed with what the machine's claimed hardware can physically deliver (decode speed is bounded by memory bandwidth). A machine that reports impossible speeds, or cannot echo back a random nonce because it is not running a real model, is quarantined. Benchmarks re-run on a schedule and whenever a machine's model list changes, and only verified machines that are not quarantined are listed in /v1/models or receive requests.",
  },
  {
    q: `What does the ${TRUSTED_SUFFIX} suffix do?`,
    a: `Add ${TRUSTED_SUFFIX} to any model id (for example qwen3.5:9b${TRUSTED_SUFFIX}) and the request runs only on hosts we have individually vetted. It costs ${TRUSTED_PRICE_MULTIPLIER}x the normal price, and hosts on that route keep ${pct(TRUSTED_HOST_SHARE)} of it. Use it for anything you would not send to an arbitrary community machine.`,
  },
  {
    q: "Who can see my prompts?",
    a: `The host machine that runs your request processes your prompt and can see it while it does; that is how inference works. The host agent does not log or save prompts or answers, and hosts are never told who sent a request: they receive no name, email address or API key. We store request metadata (time, model, token counts, cost), not prompts or answers; the only exception is Batch API files you upload, which are deleted after ${DEFAULT_BATCH_RETENTION_MS / 86_400_000} days. The privacy policy has the full list.`,
  },
  {
    q: "What happens if a host fails mid-answer?",
    a: "The request continues on another host on the same response, starting from the text you already received, and each host is paid only for what it produced. A request that ends in an error is free, even if part of an answer was streamed first.",
  },
  {
    q: "How does the starter credit work?",
    a: `Every new account gets ${STARTER} of free credit, with no card needed. It is spent before any credit you buy. When you want more, buy a prepaid pack; there is no subscription and no monthly minimum.`,
  },
  {
    q: "How do ?ref= referral links work?",
    a: `If you arrive through a link with ?ref= on it, the code is remembered in a cookie for ${REF_COOKIE_MAX_AGE_S / 86_400} days (the last link you clicked wins) and saved to your account once you sign in, so we know who sent you. It does not change your prices or your starter credit, and no referral reward is paid out today.`,
  },
  {
    q: "What are the limits?",
    a: `Open-weight models only (no GPT, Claude or Gemini). Each key can send ${DEFAULT_RATE_LIMIT_RPM} requests a minute and each account can run ${DEFAULT_MAX_CONCURRENT_PER_USER} requests at once. Hosts are consumer machines, so there is no SLA and capacity is small and growing: when every host is busy you get an immediate 429 with Retry-After instead of a long wait.`,
  },
];

/** A model the snippets can name: a live one with a free host if possible. */
function sampleModelId(rates: readonly ModelRate[] | null): string {
  const live = rates?.filter((r) => !r.trusted);
  return live?.find((r) => r.availableHosts > 0)?.id ?? live?.[0]?.id ?? "llama3.2:3b";
}

export function PublicBuyerPage({
  apiUrl,
  siteUrl,
  rates,
  packs,
}: {
  /** https origin of the API, without /v1. */
  apiUrl: string;
  siteUrl: string;
  rates: ModelRate[] | null;
  /** Packs Stripe can sell right now (their price env var is set). */
  packs: PackId[];
}) {
  const api = `${apiUrl}/v1`;
  const model = sampleModelId(rates);
  const tabs = [
    { label: "Python (openai SDK)", code: pythonSdk(apiUrl, model), hint: "pip install openai, then set P2P_API_KEY to your VRAMGrid key." },
    { label: "Node.js (openai SDK)", code: nodeSdk(apiUrl, model), hint: "npm install openai, set P2P_API_KEY, run as an ES module (.mjs)." },
    { label: "curl (macOS / Linux)", code: curlUnix(apiUrl, model) },
    {
      label: "curl (Windows cmd)",
      code: curlWindowsCmd(apiUrl, model),
      hint: "Paste into Command Prompt. In PowerShell, run `cmd` first (PowerShell mangles the escaped quotes).",
    },
  ];
  const ownPrices = Object.entries(MODEL_PRICES);
  const service = {
    "@context": "https://schema.org",
    "@type": "Service",
    name: "VRAMGrid API",
    serviceType: "LLM inference API",
    description: BUYER_DESCRIPTION,
    url: `${siteUrl}/buyer`,
    provider: { "@type": "Organization", name: "VRAMGrid", url: siteUrl },
    ...(packs.length
      ? {
          offers: packs.map((id) => ({
            "@type": "Offer",
            name: `${CREDIT_PACKS[id].label} prepaid API credit`,
            price: (CREDIT_PACKS[id].cents / 100).toFixed(2),
            priceCurrency: "USD",
            url: `${siteUrl}${SIGNUP_HREF}`,
          })),
        }
      : {}),
  };

  return (
    <article className="mx-auto max-w-4xl space-y-14 pb-10">
      <header>
        <p className="font-mono text-xs uppercase tracking-widest text-sky-400">for developers</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-balance sm:text-4xl">{BUYER_TITLE}</h1>
        <p className="mt-4 max-w-2xl text-zinc-300">
          Keep your OpenAI SDK, change one line. VRAMGrid serves open-weight models from verified community GPUs and Apple Silicon Macs at{" "}
          <Code>{api}</Code>, with streaming chat completions, tool calling and a half-price Batch API. You pay per token from prepaid credit,
          at rates printed below.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Link href={SIGNUP_HREF} className="rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-emerald-400">
            Get an API key: {STARTER} free credit
          </Link>
          <Link href="/docs" className="rounded-md border border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-300 hover:bg-zinc-900">
            Read the API docs
          </Link>
        </div>
        <GridStatusPill className="mt-5" />
        <ul className="mt-5 flex flex-wrap gap-2 text-xs">
          {[
            "POST /v1/chat/completions",
            "/v1/files + /v1/batches",
            "GET /v1/models",
            `${TRUSTED_SUFFIX} vetted-host routing`,
            "No card to start",
          ].map((chip) => (
            <li key={chip} className="rounded-md border border-zinc-800 bg-zinc-900/50 px-2.5 py-1 font-mono text-zinc-300">
              {chip}
            </li>
          ))}
        </ul>
      </header>

      <Section id="quickstart" title="Quickstart in three steps">
        <ol className="space-y-6">
          <Step n={1} title="Create an account">
            Sign up with an email address. {STARTER} of starter credit is added at once; no card needed.{" "}
            <Link href={SIGNUP_HREF} className="text-sky-400 hover:underline">
              Sign up
            </Link>
          </Step>
          <Step n={2} title="Create an API key">
            On this page, once you are signed in. The key is shown once and stored only as a hash; you can give each key its own spend limit.
          </Step>
          <Step n={3} title="Point your client at VRAMGrid">
            Set the base URL to <Code>{api}</Code> and use your key as the API key. Everything else stays OpenAI-shaped.
            <div className="mt-3">
              <SnippetTabs tabs={tabs} />
            </div>
          </Step>
        </ol>
        <p className="text-sm text-zinc-500">
          Coding agents (OpenCode, Cline, Roo Code, Continue) take the same base URL:{" "}
          <Link href="/docs" className="text-sky-400 hover:underline">
            ready-made configs in the docs
          </Link>
          .
        </p>
      </Section>

      <Section id="pricing" title="Transparent pricing" subtitle="Per 1M tokens. Input is the prompt, output is what the model generates.">
        <Card className="overflow-x-auto">
          <table className="w-full">
            <thead className="border-b border-zinc-800">
              <tr>
                <th className={th}>Model size</th>
                <th className={`${th} text-right`}>Input</th>
                <th className={`${th} text-right`}>Output</th>
                <th className={`${th} text-right`}>Batch input</th>
                <th className={`${th} text-right`}>Batch output</th>
              </tr>
            </thead>
            <tbody>
              {PRICE_TIERS.map((t) => (
                <tr key={t.name} className="border-b border-zinc-800/60 last:border-0">
                  <td className={td}>
                    <span className="font-medium capitalize text-zinc-100">{t.name}</span> <span className="text-zinc-500">{t.paramsHint}</span>
                  </td>
                  <td className={`${td} text-right font-mono tabular-nums`}>{perMillionUsd(t.promptMicrocentsPerToken)}</td>
                  <td className={`${td} text-right font-mono tabular-nums`}>{perMillionUsd(t.completionMicrocentsPerToken)}</td>
                  <td className={`${td} text-right font-mono tabular-nums text-zinc-400`}>
                    {perMillionUsd(t.promptMicrocentsPerToken * BATCH_PRICE_MULTIPLIER)}
                  </td>
                  <td className={`${td} text-right font-mono tabular-nums text-zinc-400`}>
                    {perMillionUsd(t.completionMicrocentsPerToken * BATCH_PRICE_MULTIPLIER)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        {ownPrices.length ? (
          <p className="text-sm text-zinc-500">
            Models with their own price:{" "}
            {ownPrices.map(([id, p], i) => (
              <span key={id}>
                {i ? ", " : ""}
                <Code>{id}</Code> {perMillionUsd(p.promptMicrocentsPerToken)} in / {perMillionUsd(p.completionMicrocentsPerToken)} out
              </span>
            ))}
            . <Code>{`<model>${TRUSTED_SUFFIX}`}</Code> costs {TRUSTED_PRICE_MULTIPLIER}x. Failed requests cost {formatUsd(0)}.
          </p>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Card className="p-5">
            <h3 className="font-medium text-zinc-100">Real time: chat completions</h3>
            <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-zinc-400">
              <li>Streaming or one JSON response, with usage in every response.</li>
              <li>Tool calling on models whose hosts support it (listed in each model&apos;s supported_parameters).</li>
              <li>
                {DEFAULT_RATE_LIMIT_RPM} requests/min per key, {DEFAULT_MAX_CONCURRENT_PER_USER} running at once per account.
              </li>
              <li>Best for chat, coding agents and anything a person is waiting on.</li>
            </ul>
          </Card>
          <Card className="p-5">
            <h3 className="font-medium text-zinc-100">Batch: {BATCH_DISCOUNT_PCT} off</h3>
            <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-zinc-400">
              <li>
                Upload a JSONL file to <Code>/v1/files</Code>, start it with <Code>/v1/batches</Code>, the same format as OpenAI&apos;s Batch API.
              </li>
              <li>Runs on idle hosts, never ahead of live traffic; results within 24 h.</li>
              <li>
                Up to {DEFAULT_BATCH_MAX_REQUESTS.toLocaleString("en-US")} requests and {DEFAULT_BATCH_MAX_FILE_BYTES / MB} MB per file.
              </li>
              <li>Best for evals, bulk classification, extraction and summaries nobody waits on.</li>
            </ul>
          </Card>
        </div>

        <div>
          <h3 className="font-medium text-zinc-100">Prepaid credit packs</h3>
          <p className="mt-1 text-sm text-zinc-500">One-time payments through Stripe Checkout after you sign in. No subscription, no monthly minimum.</p>
          {packs.length ? (
            <ul className="mt-3 flex flex-wrap gap-3">
              {packs.map((id) => {
                const pack = CREDIT_PACKS[id];
                return (
                  <li
                    key={id}
                    className={`rounded-lg border px-5 py-3 text-lg font-semibold tabular-nums ${
                      pack.featured ? "border-emerald-500/50 bg-emerald-500/5 text-emerald-300" : "border-zinc-800 bg-zinc-900/50 text-zinc-100"
                    }`}
                  >
                    {pack.label}
                    {pack.featured ? <span className="ml-2 align-middle text-xs font-medium text-emerald-400">popular</span> : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </Section>

      <Section id="models" title="Models on the grid now" subtitle="Live from GET /v1/models. The grid serves whatever its verified hosts run.">
        <LiveModels rates={rates} />
        <p className="text-sm text-zinc-500">
          A model name without a tag (<Code>llama3.2</Code>) is served as <Code>llama3.2:latest</Code> when a host has that.{" "}
          <Link href="/pricing" className="text-sky-400 hover:underline">
            Full pricing
          </Link>
        </p>
      </Section>

      <FaqSection faqs={FAQS} />
      <p className="-mt-8 text-sm text-zinc-500">
        More detail:{" "}
        <Link href="/privacy" className="text-sky-400 hover:underline">
          privacy policy
        </Link>
        ,{" "}
        <Link href="/docs" className="text-sky-400 hover:underline">
          API docs
        </Link>
        ,{" "}
        <Link href="/ai-info" className="text-sky-400 hover:underline">
          fact sheet
        </Link>
        .
      </p>

      <Card className="flex flex-wrap items-center justify-between gap-4 border-emerald-500/30 bg-emerald-500/5 p-6">
        <div>
          <div className="font-medium text-zinc-100">Try it with {STARTER} of free credit</div>
          <p className="mt-1 text-sm text-zinc-400">One sign-up, one key, one base_url change.</p>
        </div>
        <Link href={SIGNUP_HREF} className="rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-emerald-400">
          Create an account
        </Link>
      </Card>

      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdString(service) }} />
    </article>
  );
}

function LiveModels({ rates }: { rates: ModelRate[] | null }) {
  if (rates === null || rates.length === 0) {
    return (
      <Card>
        <Empty>
          {rates === null ? "The live catalog is unavailable right now." : "No hosts are serving models right now."} Model families recently
          served: {FALLBACK_MODEL_FAMILIES.join(", ")}.
        </Empty>
      </Card>
    );
  }
  return (
    <Card>
      <ul className="divide-y divide-zinc-800/60">
        {rates.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <span className="break-all font-mono text-sm text-zinc-200">{r.id}</span> <TierBadge rate={r} />
              <div className="mt-1">
                <RateLine rate={r} />
              </div>
            </div>
            <Badge tone={r.availableHosts > 0 ? "green" : "amber"}>
              {r.availableHosts}/{r.hosts} hosts free
            </Badge>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Section({ id, title, subtitle, children }: { id: string; title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
      {subtitle ? <p className="mt-1 text-sm text-zinc-500">{subtitle}</p> : null}
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-4">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-emerald-500/40 font-mono text-sm text-emerald-300">
        {n}
      </span>
      <div className="min-w-0 flex-1 text-sm text-zinc-400">
        <div className="font-medium text-zinc-100">{title}</div>
        <div className="mt-1">{children}</div>
      </div>
    </li>
  );
}
