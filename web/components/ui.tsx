// Small presentational primitives (server-safe).
import type { ReactNode } from "react";

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-xl border border-zinc-800 bg-zinc-900/50 ${className}`}>{children}</div>;
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <Card className="p-5">
      <div className="text-xs font-medium uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="mt-2 text-2xl font-semibold tabular-nums text-zinc-100">{value}</div>
      {hint ? <div className="mt-1 text-xs text-zinc-500">{hint}</div> : null}
    </Card>
  );
}

const tones = {
  green: "bg-emerald-500/10 text-emerald-400 ring-emerald-500/20",
  red: "bg-red-500/10 text-red-400 ring-red-500/20",
  amber: "bg-amber-500/10 text-amber-400 ring-amber-500/20",
  zinc: "bg-zinc-500/10 text-zinc-400 ring-zinc-500/20",
} as const;

/** `title` shows on hover; screen readers get the same text, since they don't announce `title` reliably. */
export function Badge({ tone = "zinc", title, children }: { tone?: keyof typeof tones; title?: string; children: ReactNode }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tones[tone]}${title ? " cursor-help" : ""}`}
    >
      {children}
      {title ? <span className="sr-only">: {title}</span> : null}
    </span>
  );
}

export function SectionTitle({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-4">
      <div>
        <h2 className="text-base font-semibold text-zinc-100">{title}</h2>
        {subtitle ? <p className="mt-0.5 text-sm text-zinc-500">{subtitle}</p> : null}
      </div>
      {action}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-5 py-8 text-center text-sm text-zinc-500">{children}</div>;
}

export function Notice({ tone = "amber", children }: { tone?: "amber" | "red" | "green"; children: ReactNode }) {
  const c = {
    amber: "border-amber-500/30 bg-amber-500/5 text-amber-300",
    red: "border-red-500/30 bg-red-500/5 text-red-300",
    green: "border-emerald-500/30 bg-emerald-500/5 text-emerald-300",
  }[tone];
  return <div className={`rounded-lg border px-4 py-3 text-sm ${c}`}>{children}</div>;
}

export const th = "px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wider text-zinc-500";
export const td = "px-4 py-3 align-top text-sm text-zinc-300";

export function timeAgo(iso: string | null): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(s, 0)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const fmtInt = (n: number) => new Intl.NumberFormat("en-US").format(n);
