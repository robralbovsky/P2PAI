// Landing: what VRAMGrid is, the live grid, a drop-in code sample, both sides of the marketplace, pricing.
import Link from "next/link";
import type { ReactNode } from "react";
import {
  BATCH_PRICE_MULTIPLIER,
  HOST_CREDIT_BONUS,
  HOST_PAYOUT_SHARE,
  PRICE_TIERS,
  TRUSTED_HOST_SHARE,
  TRUSTED_PRICE_MULTIPLIER,
  TRUSTED_SUFFIX,
  perMillionLabel,
} from "@p2pai/shared/pricing";
import { DEFAULT_MAX_CONCURRENT_PER_USER, DEFAULT_RATE_LIMIT_RPM } from "@p2pai/shared/limits";
import { Card } from "@/components/ui";
import { ApiSnippets } from "@/components/landing/api-snippets";
import { GridStatusBar } from "@/components/landing/grid-status";
import { ModelProvider } from "@/components/landing/model-context";
import { CREDIT_PACKS, PACK_IDS } from "@/lib/credit-packs";
import { PUBLIC_API_URL } from "@/lib/env";
import { currentUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const HOST_SHARE = `${Math.round(HOST_PAYOUT_SHARE * 100)}%`;
const PACKS = `${CREDIT_PACKS[PACK_IDS[0]!].label}–${CREDIT_PACKS[PACK_IDS[PACK_IDS.length - 1]!].label}`;
const BONUS = `${Math.round(HOST_CREDIT_BONUS * 100)}%`;
const BATCH_OFF = `${Math.round((1 - BATCH_PRICE_MULTIPLIER) * 100)}%`;

export default async function Home() {
  const user = await currentUser();
  // Signed in → straight to the dashboard; otherwise create an account first, then land there.
  // /host is public (setup guide + security FAQ), so prospective hosts read it before signing up.
  const buyerHref = user ? "/buyer" : "/login?mode=signup&next=/buyer";
  const hostHref = "/host";

  return (
    <ModelProvider>
      <div className="space-y-20">
        {/* ── Hero ── */}
        <section className="pt-4 sm:pt-8">
          <p className="font-mono text-xs uppercase tracking-widest text-emerald-400">peer-to-peer AI inference</p>
          <h1 className="mt-3 max-w-4xl text-4xl font-semibold leading-[1.1] tracking-tight text-balance sm:text-6xl">
            Open-weight LLMs on community GPUs, behind one OpenAI-compatible API.
          </h1>
          <p className="mt-5 max-w-2xl text-lg text-pretty text-zinc-400">
            VRAMGrid routes your <code className="font-mono text-zinc-300">/v1/chat/completions</code> calls to verified home
            GPUs and Apple Silicon Macs. Developers get cheap streaming inference. Hosts get paid for idle VRAM.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <CtaLink href={buyerHref} tone="sky">
              Get an API Key
            </CtaLink>
            <CtaLink href={hostHref} tone="emerald">
              Earn With Your GPU
            </CtaLink>
          </div>
          <p className="mt-4 text-xs text-zinc-500">
            Prepaid {PACKS} credit packs · hosts keep {HOST_SHARE} of what buyers pay · no monthly fees
          </p>
          <div className="mt-10">
            <GridStatusBar />
          </div>
        </section>

        {/* ── Drop-in snippet ── */}
        <section id="api" className="grid scroll-mt-20 gap-8 lg:grid-cols-5">
          <div className="lg:col-span-2">
            <p className="font-mono text-xs uppercase tracking-widest text-sky-400">drop-in compatible</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">Drop-in OpenAI compatibility: switch in 1 line</h2>
            <p className="mt-3 text-zinc-400">
              Keep your OpenAI SDK. Point <code className="font-mono text-zinc-300">base_url</code> at{" "}
              <code className="break-all font-mono text-zinc-300">{PUBLIC_API_URL}/v1</code> and use your VRAMGrid key. Same request
              shape, same SSE streaming, usage on every response.
            </p>
            <ul className="mt-5 space-y-2 text-sm text-zinc-400">
              <Check>Streaming and non-streaming chat completions</Check>
              <Check>Automatic mid-stream failover if a host drops</Check>
              <Check>Pick any live model from the grid above</Check>
            </ul>
            <p className="mt-5 text-sm">
              <Link href="/docs" className="text-sky-400 hover:underline">
                Read the API docs
              </Link>{" "}
              <span className="text-zinc-500">for limits, errors and what is supported.</span>
            </p>
          </div>
          <div className="min-w-0 lg:col-span-3">
            <ApiSnippets baseUrl={PUBLIC_API_URL} />
          </div>
        </section>

        {/* ── Buyers vs hosts ── */}
        <section className="grid gap-6 md:grid-cols-2">
          <Audience
            eyebrow="For buyers"
            eyebrowClass="text-sky-400"
            title="Developers: inference without the cloud bill"
            points={[
              <>
                <b className="font-medium text-zinc-200">Prepaid credit packs ({PACKS}).</b> Top up when you want. No subscription and no surprise
                monthly invoice.
              </>,
              <>
                <b className="font-medium text-zinc-200">OpenAI-compatible SSE streaming endpoint.</b> Works with the official SDKs, LangChain,
                and anything that takes a base URL.
              </>,
              <>
                <b className="font-medium text-zinc-200">One published limit for everyone.</b> {DEFAULT_RATE_LIMIT_RPM} requests per minute per key and{" "}
                {DEFAULT_MAX_CONCURRENT_PER_USER} running at once per account, with <code className="font-mono">Retry-After</code> on every 429. Requests go
                to the least-busy verified host, and failed requests are free.
              </>,
            ]}
            cta={
              <CtaLink href={buyerHref} tone="sky">
                Get an API Key
              </CtaLink>
            }
          />
          <Audience
            eyebrow="For hosts"
            eyebrowClass="text-emerald-400"
            title="GPU owners: turn idle VRAM into income"
            points={[
              <>
                <b className="font-medium text-zinc-200">Earn {HOST_SHARE} of every paid token</b> your machine generates, metered by the
                orchestrator. Take it as API credit with a {BONUS} bonus, or as cash once payouts open.
              </>,
              <>
                <b className="font-medium text-zinc-200">Works with Ollama on macOS, Windows and Linux</b>, plus MLX, LM Studio and
                llama.cpp servers. Your models stay on your machine.
              </>,
              <>
                <b className="font-medium text-zinc-200">Connects in one command.</b> It dials out, so there are no ports to open and it works
                behind any home router. It can serve only while you are away.
              </>,
            ]}
            cta={
              <CtaLink href={hostHref} tone="emerald">
                Earn With Your GPU
              </CtaLink>
            }
          />
        </section>

        {/* ── Pricing ── */}
        <section>
          <h2 className="mb-1 text-lg font-semibold">Pricing</h2>
          <p className="mb-4 text-sm text-zinc-500">
            Per 1M tokens, by model size (some community models have their own price, see <code className="font-mono">GET /v1/models</code>). Billed
            from your prepaid balance.{" "}
            <Link href="/pricing" className="text-sky-400 hover:underline">
              Live per-model rates
            </Link>
          </p>
          <Card className="overflow-x-auto">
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
                      {t.name}{" "}
                      <span className="text-zinc-500">{Number.isFinite(t.maxBytes) ? `(≤ ${t.maxBytes / 1e9} GB weights)` : "(larger)"}</span>
                    </td>
                    <td className="px-5 py-3 font-mono text-zinc-300">{perMillionLabel(t.promptMicrocentsPerToken)}</td>
                    <td className="px-5 py-3 font-mono text-zinc-300">{perMillionLabel(t.completionMicrocentsPerToken)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <ul className="mt-3 space-y-1 text-sm text-zinc-500">
            <li>
              <b className="font-medium text-zinc-300">Batch API: {BATCH_OFF} off.</b> Upload a JSONL file to <code className="font-mono">/v1/batches</code>{" "}
              (OpenAI format); results within 24 h, run on idle hosts.
            </li>
            <li>
              <b className="font-medium text-zinc-300">Vetted hosts: add <code className="font-mono">{TRUSTED_SUFFIX}</code> to a model id</b> to run only on
              identity-checked hosts with a long clean record, at {TRUSTED_PRICE_MULTIPLIER}x the price ({Math.round(TRUSTED_HOST_SHARE * 100)}% to the host).
            </li>
          </ul>
        </section>
      </div>
    </ModelProvider>
  );
}

function CtaLink({ href, tone, children }: { href: string; tone: "sky" | "emerald"; children: ReactNode }) {
  const styles =
    tone === "emerald"
      ? "bg-emerald-500 text-zinc-950 hover:bg-emerald-400 focus-visible:outline-emerald-400"
      : "bg-sky-400 text-zinc-950 hover:bg-sky-300 focus-visible:outline-sky-300";
  return (
    <Link
      href={href}
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-5 py-3 text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2 ${styles}`}
    >
      {children} <span aria-hidden>→</span>
    </Link>
  );
}

function Check({ children }: { children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <span className="mt-0.5 text-emerald-400" aria-hidden>
        ✓
      </span>
      <span>{children}</span>
    </li>
  );
}

function Audience(props: { eyebrow: string; eyebrowClass: string; title: string; points: ReactNode[]; cta: ReactNode }) {
  return (
    <Card className="flex flex-col p-6 sm:p-8">
      <div className={`text-sm font-medium ${props.eyebrowClass}`}>{props.eyebrow}</div>
      <h2 className="mt-1 text-xl font-semibold tracking-tight">{props.title}</h2>
      <ul className="mt-5 flex-1 space-y-3 text-sm text-zinc-400">
        {props.points.map((p, i) => (
          <li key={i} className="flex gap-2.5">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-zinc-600" aria-hidden />
            <span>{p}</span>
          </li>
        ))}
      </ul>
      <div className="mt-7 [&>a]:w-full sm:[&>a]:w-auto">{props.cta}</div>
    </Card>
  );
}
