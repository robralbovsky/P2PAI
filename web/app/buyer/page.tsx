// Buyer API Key Dashboard — Phase 2 placeholder.
// Will create/revoke keys and show usage per key via Supabase (see CLAUDE.md §5, Phase 2).
export default function BuyerDashboard() {
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">API keys</h1>
        <p className="mt-1 text-sm text-zinc-500">Phase 2: create and revoke keys, set spend caps, and see usage per key.</p>
      </div>

      <div className="rounded-lg border border-dashed border-zinc-300 p-6 dark:border-zinc-700">
        <div className="flex items-center justify-between">
          <div>
            <div className="font-medium">No keys yet</div>
            <div className="text-sm text-zinc-500">Keys are shown once at creation and stored only as a SHA-256 hash.</div>
          </div>
          <button disabled className="cursor-not-allowed rounded-md bg-zinc-300 px-4 py-2 text-sm font-medium text-zinc-500 dark:bg-zinc-800">
            Create key
          </button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        {["Requests (30d)", "Tokens (30d)", "Credit balance"].map((label) => (
          <div key={label} className="rounded-lg border border-dashed border-zinc-300 p-5 dark:border-zinc-700">
            <div className="text-sm text-zinc-500">{label}</div>
            <div className="mt-1 text-2xl font-semibold text-zinc-400">—</div>
          </div>
        ))}
      </div>

      <p className="text-sm text-zinc-500">
        Until then, operators mint keys with <code className="font-mono">POST /admin/keys</code> or{" "}
        <code className="font-mono">npm run key:create -w orchestrator</code>.
      </p>
    </div>
  );
}
