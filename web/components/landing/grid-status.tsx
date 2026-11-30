"use client";
// Live network strip: status dot, online/verified/free nodes, model badges. Data and polling come from
// useGridStatus (components/grid-status.tsx); any failure renders a quiet "reconnecting" state, never an error.
import { Metric, StatusDot, useGridStatus } from "@/components/grid-status";
import { gridHeadline } from "@/lib/grid";
import { useModel } from "./model-context";

export function GridStatusBar() {
  const grid = useGridStatus();
  const { model, setModel } = useModel();

  if (grid === undefined) return <Skeleton />;

  const reachable = !!grid?.reachable;
  const { tone, label, showCounts } = gridHeadline(grid);
  const models = grid?.models ?? [];

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50" aria-live="polite">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 text-sm">
        <span className="flex items-center gap-2 font-medium text-zinc-100">
          <StatusDot tone={tone} />
          {label}
        </span>
        {grid && showCounts ? (
          <>
            <Metric value={grid.nodesOnline} label={grid.nodesOnline === 1 ? "node online" : "nodes online"} />
            <Metric value={grid.nodesVerified} label="verified" />
            {grid.nodesAvailable !== null ? <Metric value={grid.nodesAvailable} label="free now" /> : null}
            <Metric value={models.length} label={models.length === 1 ? "model live" : "models live"} />
          </>
        ) : reachable ? (
          <span className="text-zinc-500">No hosts connected right now.</span>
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
