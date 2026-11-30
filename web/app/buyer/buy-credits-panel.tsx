"use client";
// Credit pack buttons: POST the pack id, then hand the browser to Stripe Checkout.
import { useState } from "react";
import { Card, Notice } from "@/components/ui";
import { CREDIT_PACKS, PACK_IDS, type PackId } from "@/lib/credit-packs";

export function BuyCreditsPanel() {
  const [pending, setPending] = useState<PackId | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function buy(packId: PackId) {
    setPending(packId);
    setError(null);
    try {
      const res = await fetch("/api/stripe/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packId }),
      });
      const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !body.url) throw new Error(body.error ?? `Checkout failed (${res.status})`);
      // Keep the spinner up: the page is about to unload.
      window.location.assign(body.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Checkout failed");
      setPending(null);
    }
  }

  return (
    <Card className="p-5">
      <div className="grid gap-3 sm:grid-cols-2">
        {PACK_IDS.map((id) => {
          const pack = CREDIT_PACKS[id];
          const busy = pending === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => buy(id)}
              disabled={pending !== null}
              aria-busy={busy}
              className="group flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4 text-left transition hover:border-emerald-500/60 hover:bg-zinc-800/60 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span>
                <span className="block text-2xl font-semibold tabular-nums text-zinc-100">{pack.label}</span>
                <span className="mt-0.5 block text-xs text-zinc-500">{pack.label} of inference credit</span>
              </span>
              <span className="flex items-center gap-2 rounded-md bg-emerald-500 px-3.5 py-2 text-sm font-medium text-zinc-950 group-hover:bg-emerald-400">
                {busy ? (
                  <>
                    <span className="size-3.5 animate-spin rounded-full border-2 border-zinc-950/30 border-t-zinc-950" aria-hidden />
                    Redirecting…
                  </>
                ) : (
                  "Buy"
                )}
              </span>
            </button>
          );
        })}
      </div>
      {error ? (
        <div className="mt-4">
          <Notice tone="red">{error}</Notice>
        </div>
      ) : null}
      <p className="mt-3 text-xs text-zinc-500">Secure checkout by Stripe. Credits are added as soon as Stripe confirms the payment.</p>
    </Card>
  );
}
