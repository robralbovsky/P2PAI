// Host Earnings Dashboard — Phase 2 placeholder.
// Will read per-node ledger roll-ups from Supabase (see CLAUDE.md §5, Phase 2).
const placeholderNodes = [
  { name: "Your Mac (Node #1)", chip: "Apple M-series", status: "—", tokens: "—", earnings: "—" },
];

export default function HostDashboard() {
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Host earnings</h1>
        <p className="mt-1 text-sm text-zinc-500">Phase 2: sign in with Supabase Auth to see your nodes, tokens served and payouts.</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        {["Tokens served (30d)", "Estimated earnings", "Next payout"].map((label) => (
          <div key={label} className="rounded-lg border border-dashed border-zinc-300 p-5 dark:border-zinc-700">
            <div className="text-sm text-zinc-500">{label}</div>
            <div className="mt-1 text-2xl font-semibold text-zinc-400">—</div>
          </div>
        ))}
      </div>

      <table className="w-full text-left text-sm">
        <thead className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800">
          <tr>
            <th className="py-2 font-medium">Node</th>
            <th className="py-2 font-medium">Hardware</th>
            <th className="py-2 font-medium">Status</th>
            <th className="py-2 font-medium">Tokens</th>
            <th className="py-2 font-medium">Earnings</th>
          </tr>
        </thead>
        <tbody>
          {placeholderNodes.map((n) => (
            <tr key={n.name} className="border-b border-zinc-100 dark:border-zinc-900">
              <td className="py-2">{n.name}</td>
              <td className="py-2">{n.chip}</td>
              <td className="py-2">{n.status}</td>
              <td className="py-2 tabular-nums">{n.tokens}</td>
              <td className="py-2 tabular-nums">{n.earnings}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="text-sm text-zinc-500">
        Until then, operators can read the live ledger with <code className="font-mono">GET /admin/ledger</code> on the orchestrator.
      </p>
    </div>
  );
}
