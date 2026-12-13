// Building blocks of the AI-search pages (/ai-info, /compare/*): plain server-rendered HTML with real headings, tables
// and lists, so crawlers and assistants read the same text people do.
import Link from "next/link";
import type { ReactNode } from "react";
import { Card, td, th } from "@/components/ui";
import { type Faq, faqJsonLd, jsonLdString } from "@/lib/geo";

export function PageHeader({ eyebrow, title, children, updated }: { eyebrow: string; title: string; children: ReactNode; updated: string }) {
  return (
    <header>
      <p className="font-mono text-xs uppercase tracking-widest text-sky-400">{eyebrow}</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight text-balance">{title}</h1>
      <div className="mt-4 space-y-3 text-zinc-300">{children}</div>
      <p className="mt-4 text-xs text-zinc-500">
        Last updated: <time dateTime={updated}>{longDate(updated)}</time>
      </p>
    </header>
  );
}

export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
      <div className="mt-4 space-y-3 text-sm leading-relaxed text-zinc-400">{children}</div>
    </section>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return <code className="break-words rounded bg-zinc-900 px-1 py-0.5 font-mono text-[13px] text-zinc-200">{children}</code>;
}

export function A({ href, children }: { href: string; children: ReactNode }) {
  return /^https?:/.test(href) || href.endsWith(".txt") ? (
    <a href={href} className="text-sky-400 hover:underline">
      {children}
    </a>
  ) : (
    <Link href={href} className="text-sky-400 hover:underline">
      {children}
    </Link>
  );
}

export function Bullets({ items }: { items: ReactNode[] }) {
  return (
    <ul className="list-disc space-y-2 pl-5">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

/** Rows are criteria, columns are platforms; the first column is VRAMGrid. */
export function CompareTable({ columns, rows }: { columns: string[]; rows: { label: string; cells: ReactNode[] }[] }) {
  return (
    <Card className="overflow-x-auto">
      <table className="w-full min-w-[640px]">
        <thead className="border-b border-zinc-800">
          <tr>
            <th className={th} scope="col">
              <span className="sr-only">Criterion</span>
            </th>
            {columns.map((c) => (
              <th key={c} className={`${th} text-zinc-300`} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className="border-b border-zinc-800/60 last:border-0">
              <th scope="row" className={`${td} w-40 text-left font-medium text-zinc-100`}>
                {r.label}
              </th>
              {r.cells.map((cell, i) => (
                <td key={i} className={`${td} text-zinc-400`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/** Visible Q&A plus the matching FAQPage JSON-LD (the same strings, so the markup never claims what the page doesn't say). */
export function FaqSection({ faqs }: { faqs: readonly Faq[] }) {
  return (
    <Section id="faq" title="Frequently asked questions">
      <dl className="space-y-5">
        {faqs.map((f) => (
          <div key={f.q}>
            <dt className="font-medium text-zinc-100">{f.q}</dt>
            <dd className="mt-1">{f.a}</dd>
          </div>
        ))}
      </dl>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdString(faqJsonLd(faqs)) }} />
    </Section>
  );
}

function longDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}
