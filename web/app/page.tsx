// Network overview. Reads the orchestrator's public /health endpoint at request time.
export const dynamic = "force-dynamic";

const ORCH = process.env.NEXT_PUBLIC_ORCHESTRATOR_URL ?? "http://localhost:8787";

interface Health {
  ok: boolean;
  uptimeSec: number;
  nodesOnline: number;
  nodesVerified: number;
  models: string[];
}

async function getHealth(): Promise<Health | null> {
  try {
    const res = await fetch(`${ORCH}/health`, { cache: "no-store", signal: AbortSignal.timeout(2000) });
    return res.ok ? ((await res.json()) as Health) : null;
  } catch {
    return null;
  }
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-5 dark:border-zinc-800">
      <div className="text-sm text-zinc-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export default async function Home() {
  const health = await getHealth();
  return (
    <div className="space-y-10">
      <section>
        <h1 className="text-3xl font-semibold tracking-tight">Inference from idle Macs</h1>
        <p className="mt-2 max-w-2xl text-zinc-600 dark:text-zinc-400">
          An OpenAI-compatible API served by a peer-to-peer network of Apple Silicon hosts running open-weight models.
        </p>
      </section>

      <section className="grid gap-4 sm:grid-cols-3">
        <Stat label="Orchestrator" value={health ? "online" : "offline"} />
        <Stat label="Hosts online" value={health?.nodesOnline ?? "–"} />
        <Stat label="Hosts verified" value={health?.nodesVerified ?? "–"} />
      </section>

      <section>
        <h2 className="text-lg font-semibold">Models available now</h2>
        {health?.models.length ? (
          <ul className="mt-3 flex flex-wrap gap-2">
            {health.models.map((m) => (
              <li key={m} className="rounded-full bg-zinc-200 px-3 py-1 font-mono text-sm dark:bg-zinc-800">
                {m}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-zinc-500">
            {health ? "No hosts connected yet." : `Cannot reach the orchestrator at ${ORCH}.`}
          </p>
        )}
      </section>

      <section>
        <h2 className="text-lg font-semibold">Use it</h2>
        <pre className="mt-3 overflow-x-auto rounded-lg bg-zinc-900 p-4 text-sm text-zinc-100">
{`curl ${ORCH}/v1/chat/completions \\
  -H "Authorization: Bearer $P2P_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"llama3.2:3b","stream":true,"messages":[{"role":"user","content":"Hi"}]}'`}
        </pre>
      </section>
    </div>
  );
}
