"use client";
// Interactive bits: copy-to-clipboard, pending-aware submit button, periodic refresh.
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";

/** Clipboard API needs a secure context (https or localhost); fall back to a hidden textarea elsewhere. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    el.remove();
    return ok;
  }
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
      className="shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
    >
      <span aria-live="polite">{copied ? "Copied!" : label}</span>
    </button>
  );
}

export function CodeBlock({ code }: { code: string }) {
  return (
    <div className="relative rounded-lg border border-zinc-800 bg-black/60">
      <div className="absolute right-2 top-2">
        <CopyButton text={code} />
      </div>
      <pre className="overflow-x-auto p-4 pr-20 font-mono text-[13px] leading-relaxed text-zinc-200">{code}</pre>
    </div>
  );
}

export function SubmitButton({
  children,
  variant = "primary",
  pendingText,
}: {
  children: ReactNode;
  variant?: "primary" | "danger" | "ghost";
  pendingText?: string;
}) {
  const { pending } = useFormStatus();
  const styles = {
    primary: "bg-emerald-500 text-zinc-950 hover:bg-emerald-400",
    danger: "border border-red-500/40 text-red-400 hover:bg-red-500/10",
    ghost: "border border-zinc-700 text-zinc-300 hover:bg-zinc-800",
  }[variant];
  return (
    <button type="submit" disabled={pending} className={`rounded-md px-3.5 py-2 text-sm font-medium transition disabled:opacity-50 ${styles}`}>
      {pending ? (pendingText ?? "Working…") : children}
    </button>
  );
}

/** Re-render the server component every `ms` so dashboards stay live without websockets. */
export function AutoRefresh({ ms = 10_000 }: { ms?: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, ms);
    return () => clearInterval(id);
  }, [ms, router]);
  return null;
}

/** Tabbed code snippets (e.g. macOS/Linux vs Windows cmd). First tab is the default. */
export function SnippetTabs({ tabs }: { tabs: { label: string; code: string; hint?: string }[] }) {
  const [active, setActive] = useState(0);
  const tab = tabs[active] ?? tabs[0];
  if (!tab) return null;
  return (
    <div>
      <div role="tablist" className="mb-2 flex flex-wrap gap-1">
        {tabs.map((t, i) => (
          <button
            key={t.label}
            type="button"
            role="tab"
            aria-selected={i === active}
            onClick={() => setActive(i)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
              i === active ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <CodeBlock code={tab.code} />
      {tab.hint ? <p className="mt-2 text-xs text-zinc-500">{tab.hint}</p> : null}
    </div>
  );
}
