"use client";
// Live grid status, shared by the landing strip (components/landing/grid-status.tsx) and the compact pill on
// /host. Polls /api/grid (CDN-cached 15 s) every 30 s while the tab is visible. Any failure renders a quiet
// "unavailable" state with no numbers, never an error or a misleading "0 nodes".
import { useEffect, useState } from "react";
import { gridHeadline, parseGridResponse, type GridStatus, type GridTone } from "@/lib/grid";

const POLL_MS = 30_000;

async function fetchGrid(): Promise<GridStatus | null> {
  try {
    const res = await fetch("/api/grid", { cache: "no-store" });
    return res.ok ? parseGridResponse(await res.json()) : null;
  } catch {
    return null;
  }
}

/** undefined = first load still running; null = never reached the grid. */
export function useGridStatus(): GridStatus | null | undefined {
  const [grid, setGrid] = useState<GridStatus | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const g = await fetchGrid();
      // A failed poll after a good one must not keep showing the old counts as live.
      if (alive) setGrid((prev) => g ?? (prev ? { ...prev, reachable: false, ok: false, status: "unreachable" } : null));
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

  return grid;
}

export function StatusDot({ tone }: { tone: GridTone }) {
  return (
    <span className="relative flex size-2.5 shrink-0">
      {tone === "emerald" ? <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" /> : null}
      <span
        className={`relative inline-flex size-2.5 rounded-full ${tone === "emerald" ? "bg-emerald-400" : tone === "amber" ? "bg-amber-400" : "bg-zinc-500"}`}
      />
    </span>
  );
}

export function Metric({ value, label }: { value: number; label: string }) {
  return (
    <span className="text-zinc-400">
      <span className="font-semibold tabular-nums text-zinc-100">{value}</span> {label}
    </span>
  );
}

/** One-line network indicator: health, nodes online, nodes free right now, live models. */
export function GridStatusPill({ className = "" }: { className?: string }) {
  const grid = useGridStatus();
  const box = `inline-flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs ${className}`;

  if (grid === undefined) {
    return (
      <div className={box} aria-busy="true" aria-label="Loading live network status">
        {[24, 18, 14, 16].map((w, i) => (
          <span key={i} className="h-3.5 animate-pulse rounded bg-zinc-800" style={{ width: `${w * 4}px` }} />
        ))}
      </div>
    );
  }

  const { tone, label, showCounts } = gridHeadline(grid);
  const models = grid?.models ?? [];
  return (
    <div className={box} aria-live="polite" title={showCounts && models.length ? `Live models: ${models.join(", ")}` : undefined}>
      <span className="flex items-center gap-2 font-medium text-zinc-100">
        <StatusDot tone={tone} />
        {label}
      </span>
      {grid && showCounts ? (
        <>
          <Metric value={grid.nodesOnline} label={grid.nodesOnline === 1 ? "node online" : "nodes online"} />
          {grid.nodesAvailable !== null ? <Metric value={grid.nodesAvailable} label="free now" /> : null}
          <Metric value={models.length} label={models.length === 1 ? "model live" : "models live"} />
        </>
      ) : (
        <span className="text-zinc-500">{grid?.reachable ? "Be one of the first hosts online." : "Checking again every 30 s."}</span>
      )}
    </div>
  );
}
