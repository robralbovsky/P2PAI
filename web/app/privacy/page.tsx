// Privacy and data policy. Every statement here must stay true to the code: update this page when what the web app,
// orchestrator, host agent or database collect or keep changes (CLAUDE.md, decision 13 has the same rule for /host).
import type { ReactNode } from "react";
import Link from "next/link";
import { DEFAULT_BATCH_RETENTION_MS } from "@p2pai/shared/limits";
import { TRUSTED_SUFFIX } from "@p2pai/shared/pricing";

export const metadata = {
  title: "Privacy and data policy · VRAMGrid",
  description: "What VRAMGrid collects, what it never stores, who can see your prompts, and how to get your data deleted.",
};

const CONTACT_EMAIL = "robralbovsky@gmail.com";
const EFFECTIVE = "December 9, 2026";
const BATCH_DAYS = DEFAULT_BATCH_RETENTION_MS / 86_400_000;

export default function PrivacyPage() {
  return (
    <article className="mx-auto max-w-3xl space-y-10 text-sm leading-relaxed text-zinc-300">
      <header className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-100">Privacy and data policy</h1>
        <p className="text-zinc-500">Effective {EFFECTIVE}</p>
        <p>
          VRAMGrid (&quot;we&quot;) runs an OpenAI-compatible API that sends AI inference requests to computers owned by community hosts. This page
          explains what we collect, what we don&apos;t, and who can see what. It applies to vramgrid.com, the API at api.vramgrid.com, and the host
          agent, including requests that reach us through OpenRouter.
        </p>
      </header>

      <Section title="The short version">
        <List>
          <li>We do not store the content of your prompts or the model&apos;s answers. The only exception is Batch API files, which you upload yourself and which are deleted after {BATCH_DAYS} days.</li>
          <li>
            <strong className="text-zinc-100">A community host&apos;s computer processes your prompt and can see it while it does.</strong> Don&apos;t
            send data you wouldn&apos;t share with a third party, or use the <Code>{TRUSTED_SUFFIX}</Code> route, which runs only on hosts we have vetted.
          </li>
          <li>We never use your prompts or answers to train models, and we never sell your data.</li>
          <li>The site sets no analytics or advertising cookies.</li>
        </List>
      </Section>

      <Section title="Who can see your prompts">
        <p>
          When you send a request, our server passes the full conversation (your messages, and any tools you offer) to one host machine, which runs the
          model and streams the answer back. If that host fails partway, the request continues on another host, which receives the conversation plus the
          answer so far.
        </p>
        <p>
          Our host agent does not log or save prompts or answers. Hosts run it on their own computers, though, and a dishonest host could change it to
          capture what passes through. We verify that hosts run real models and quarantine machines that misreport their hardware, but we cannot see
          inside them. Hosts are not told who sent a request: they receive no name, email address or API key.
        </p>
        <p>
          Requests to <Code>{`<model>${TRUSTED_SUFFIX}`}</Code> run only on hosts we have individually vetted, at a higher price. Use it for anything
          sensitive.
        </p>
      </Section>

      <Section title="What we collect">
        <Table
          rows={[
            ["Account", "Your email address and a password (stored by our authentication provider, Supabase, as a hash; we never see it). If you arrived through a referral link, the referrer's code."],
            ["Payments", "Stripe processes card payments; we never see or store card numbers. We keep each payment's Stripe session id, amount and date, and your credit balance."],
            ["API keys and host join tokens", "Stored only as one-way hashes, plus a short non-secret prefix so you can tell them apart. The full key is shown to you once."],
            ["API usage", "For each request: time, model, API key used, whether it succeeded, token counts, cost, and an error message written by us if it failed. For each attempt on a host: which host, how long it took and its speed. Not the prompt or the answer."],
            ["Batch API files", `The files you upload and the results we write, deleted after ${BATCH_DAYS} days or when you delete them.`],
            ["Host machines", "For computers that join as hosts: the machine name (by default its computer name), processor, memory and GPU model, the AI models it offers, agent version, measured speed, verification results, connection events and earnings."],
            ["Server logs", "Our servers keep operational logs (request ids, models, token counts, errors and, for some errors, the IP address a connection came from). They never contain prompts or answers, and they are rotated automatically."],
          ]}
        />
      </Section>

      <Section title="Cookies">
        <List>
          <li>Sign-in session cookies, so you stay signed in. They are required for the dashboards.</li>
          <li>
            <Code>vramgrid_ref</Code>, set only when you open a link with a referral code, so the referral is recorded on your account when you sign up. It expires
            after 30 days and is deleted once used.
          </li>
        </List>
        <p>No analytics, advertising or third-party tracking cookies.</p>
      </Section>

      <Section title="Service providers">
        <p>We use these companies to run VRAMGrid. Each processes data only to provide its service to us.</p>
        <List>
          <li>Supabase: database and sign-in.</li>
          <li>Stripe: payments.</li>
          <li>Vercel: hosts the website.</li>
          <li>Cloudflare: carries traffic to the API (TLS and network routing).</li>
          <li>Oracle Cloud: runs the server that routes requests.</li>
          <li>Discord: operator notifications, which can include a host machine&apos;s name and verification status, never prompts or buyer details.</li>
          <li>Community hosts: process the requests routed to them, as described above.</li>
        </List>
      </Section>

      <Section title="How long we keep data">
        <List>
          <li>Prompts and answers: not stored. Batch files: {BATCH_DAYS} days.</li>
          <li>Account, usage and payment records: while your account exists, and afterwards as long as needed for accounting, tax and fraud prevention.</li>
          <li>Server logs: rotated automatically and not kept long term.</li>
        </List>
      </Section>

      <Section title="Your choices and rights">
        <p>
          You can see your keys, usage and spending on the dashboards, revoke keys and join tokens at any time, and ask us to export or delete your
          account. Email <a className="text-emerald-400 hover:underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from the address on your
          account. We answer within 30 days. Records we are required to keep, such as payments, are kept for as long as the law requires.
        </p>
      </Section>

      <Section title="Children">
        <p>VRAMGrid is not intended for anyone under 18, and we do not knowingly collect their data.</p>
      </Section>

      <Section title="Changes">
        <p>
          If this policy changes, we update this page and its effective date.
        </p>
      </Section>

      <Section title="Contact">
        <p>
          VRAMGrid, <a className="text-emerald-400 hover:underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. See also the{" "}
          <Link className="text-emerald-400 hover:underline" href="/host">
            host security FAQ
          </Link>{" "}
          and the{" "}
          <Link className="text-emerald-400 hover:underline" href="/docs">
            API documentation
          </Link>
          .
        </p>
      </Section>
    </article>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold tracking-tight text-zinc-100">{title}</h2>
      {children}
    </section>
  );
}

function List({ children }: { children: ReactNode }) {
  return <ul className="list-disc space-y-2 pl-5">{children}</ul>;
}

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-zinc-900 px-1 py-0.5 font-mono text-[13px] text-zinc-200">{children}</code>;
}

function Table({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="divide-y divide-zinc-800 rounded-lg border border-zinc-800">
      {rows.map(([term, desc]) => (
        <div key={term} className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_1fr] sm:gap-4">
          <dt className="font-medium text-zinc-100">{term}</dt>
          <dd>{desc}</dd>
        </div>
      ))}
    </dl>
  );
}
