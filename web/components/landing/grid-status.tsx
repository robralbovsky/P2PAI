"use client";
// Live network strip: status dot, online/verified nodes, model badges. Polls /api/grid every 30 s
// while the tab is visible. Any failure renders a quiet "reconnecting" state, never an error page.
import { useEffect, useState } from "react";
import type { GridStatus } from "@/lib/grid";
import { useModel } from "./model-context";

const POLL_MS = 30_000;

async function fetchGrid(): Promise<GridStatus | null> {
  try {
    const res = await fetch("/api/grid", { cache: "no-store" });
    return res.ok ? ((await res.json()) as GridStatus) : null;
  } catch {
    return null;
  }
}

export function GridStatusBar() {
  const [grid, setGrid] = useState<GridStatus | null | undefined>(undefined); // undefined = first load
  const { model, setModel } = useModel();

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const g = await fetchGrid();
      if (alive) setGrid((prev) => g ?? (prev?.reachable ? { ...prev, reachable: false, ok: false, status: "unreachable" } : null));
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

  if (grid === undefined) return <Skeleton />;

  const reachable = !!grid?.reachable;
  const ok = !!grid?.ok;
  const tone = ok ? "emerald" : reachable ? "amber" : "zinc";
  const label = ok ? "Grid online" : reachable ? "Grid degraded" : "Grid status unavailable";
  const models = grid?.models ?? [];

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50" aria-live="polite">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 text-sm">
        <span className="flex items-center gap-2 font-medium text-zinc-100">
          <span className="relative flex size-2.5">
            {ok ? <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" /> : null}
            <span
              className={`relative inline-flex size-2.5 rounded-full ${
                tone === "emerald" ? "bg-emerald-400" : tone === "amber" ? "bg-amber-400" : "bg-zinc-500"
              }`}
            />
          </span>
          {label}
        </span>
        {reachable ? (
          <>
            <Metric value={grid!.nodesOnline} label="nodes online" />
            <Metric value={grid!.nodesVerified} label="verified" />
            <Metric value={models.length} label={models.length === 1 ? "model live" : "models live"} />
          </>
        ) : (
          <span className="text-zinc-500">Reconnecting to the orchestrator… checking again every 30 s.</span>
        )}
      </div>
      {reachable ? (
        <div className="border-t border-zinc-800/80 px-4 py-2.5">
          {models.length === 0 ? (
            <p className="text-xs text-zinc-500">No models are being served right now. Hosts come online throughout the day.</p>
          ) : (
            <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:thin]" role="list" aria-label="Live models">
              {models.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="listitem"
                  title={`Use ${m} in the code sample`}
                  onClick={() => {
                    setModel(m);
                    document.getElementById("api")?.scrollIntoView({ behavior: "smooth", block: "start" });
                  }}
                  className={`shrink-0 rounded-md px-2 py-1 font-mono text-xs ring-1 ring-inset transition ${
                    m === model
                      ? "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40"
                      : "bg-zinc-800/60 text-zinc-300 ring-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Metric({ value, label }: { value: number; label: string }) {
  return (
    <span className="text-zinc-400">
      <span className="font-semibold tabular-nums text-zinc-100">{value}</span> {label}
    </span>
  );
}

function Skeleton() {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50" aria-busy="true" aria-label="Loading live grid status">
      <div className="flex flex-wrap items-center gap-6 px-4 py-3">
        {[28, 20, 16, 20].map((w, i) => (
          <span key={i} className="h-4 animate-pulse rounded bg-zinc-800" style={{ width: `${w * 4}px` }} />
        ))}
      </div>
      <div className="flex gap-1.5 border-t border-zinc-800/80 px-4 py-2.5">
        {[24, 32, 28].map((w, i) => (
          <span key={i} className="h-6 animate-pulse rounded-md bg-zinc-800/70" style={{ width: `${w * 4}px` }} />
        ))}
      </div>
    </div>
  );
}
