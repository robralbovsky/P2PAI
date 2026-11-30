"use client";
// "Founding Host Beta: X / 15 slots claimed", live. Polls /api/founding-slots every 60 s while the tab is
// visible. If the count can't be loaded it shows the slot total without a number, never an error.
import { useEffect, useState } from "react";
import { parseFoundingSlots, type FoundingSlots } from "@/lib/founding";

const POLL_MS = 60_000;

async function fetchSlots(): Promise<FoundingSlots | null> {
  try {
    const res = await fetch("/api/founding-slots", { cache: "no-store" });
    return res.ok ? parseFoundingSlots(await res.json()) : null;
  } catch {
    return null;
  }
}

export function FoundingSlotsMeter({ slots: fallbackSlots }: { slots: number }) {
  const [data, setData] = useState<FoundingSlots | null | undefined>(undefined); // undefined = first load

  useEffect(() => {
    let alive = true;
    // Keep the last good count through a failed poll.
    const load = async () => {
      const s = await fetchSlots();
      if (alive) setData((prev) => s ?? prev ?? null);
    };
    void load();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    const onVisible = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const slots = data?.slots ?? fallbackSlots;
  const claimed = data?.claimed ?? null;
  const full = claimed !== null && claimed >= slots;
  const pct = claimed === null ? 0 : Math.round((claimed / slots) * 100);

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3" aria-live="polite" aria-busy={data === undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-medium text-zinc-100">
          Founding Host Beta:{" "}
          {claimed === null ? (
            data === undefined ? (
              <span className="inline-block h-4 w-16 animate-pulse rounded bg-zinc-800 align-middle" />
            ) : (
              <span className="text-zinc-400">{slots} slots</span>
            )
          ) : (
            <span className="tabular-nums">
              {claimed} / {slots} slots claimed
            </span>
          )}
        </span>
        {claimed !== null ? (
          <span className={`text-xs ${full ? "text-zinc-500" : "text-emerald-400"}`}>{full ? "All slots claimed" : `${slots - claimed} left`}</span>
        ) : null}
      </div>
      <div
        className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-800"
        role="progressbar"
        aria-label="Founding host slots claimed"
        aria-valuemin={0}
        aria-valuemax={slots}
        aria-valuenow={claimed ?? undefined}
      >
        <div className={`h-full rounded-full transition-[width] duration-500 ${full ? "bg-zinc-500" : "bg-emerald-500"}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
