// /host. Signed out: public setup guide, security FAQ and founding-host beta, so a GPU owner can
// check what the agent does before creating an account. Signed in: the Host Earnings Dashboard
// (enroll machines, watch them live, tokens served, earnings) with the same guide built in.
import type { Metadata } from "next";
import { FOUNDING_HOST_SLOTS, HOST_CREDIT_BONUS, MIN_CASH_PAYOUT_MICROCENTS, formatUsd } from "@p2pai/shared/pricing";
import { AutoRefresh, CopyButton, SubmitButton } from "@/components/client";
import { GridStatusPill } from "@/components/grid-status";
import { Badge, Card, Empty, Notice, SectionTitle, Stat, fmtInt, td, th, timeAgo } from "@/components/ui";
import { AGENT_REPO_URL, HOST_CONTACT_URL, ORCHESTRATOR_WS_URL, SITE_URL } from "@/lib/env";
import { referralCodeFor, referralLink } from "@/lib/referral";
import { createClient, currentUser } from "@/lib/supabase/server";
import { convertEarnings, revokeJoinToken } from "./actions";
import { FoundingHostBeta, SecurityFaq, SetupGuide } from "./host-info";
import { JoinTokenPanel } from "./join-token-panel";

export const dynamic = "force-dynamic";
const SHARE_TITLE = "Founding Host Beta: 0% platform fees · VRAMGrid";
const SHARE_DESCRIPTION = `The first ${FOUNDING_HOST_SLOTS} hosts keep 100% of what buyers pay. Earn credits on idle GPUs and Macs with one outbound-only agent next to Ollama, MLX or LM Studio.`;
export const metadata: Metadata = {
  title: "Host · VRAMGrid",
  description: SHARE_DESCRIPTION,
  openGraph: { type: "website", siteName: "VRAMGrid", locale: "en_US", url: "/host", title: SHARE_TITLE, description: SHARE_DESCRIPTION },
  twitter: { card: "summary_large_image", title: SHARE_TITLE, description: SHARE_DESCRIPTION },
};

interface NodeRow {
  id: string;
  name: string | null;
  online: boolean;
  last_seen_at: string | null;
  verified: boolean;
  quarantined: boolean;
  quarantine_reason: string | null;
  hardware: { chip: string | null; cpuModel: string; totalMemBytes: number; gpus?: { name: string }[] } | null;
  /** As the agent reported them (ModelInfo); `tools` is absent for agents from before tool calling. */
  models: { id: string; tools?: boolean | null }[];
  tps: Record<string, number>;
}
interface StatRow {
  node_id: string;
  jobs: number;
  prompt_tokens: number;
  completion_tokens: number;
  payout_microcents: number;
}
interface TokenRow {
  id: string;
  token_prefix: string;
  label: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  use_count: number;
}

/** "online" flag + a heartbeat-written timestamp: stale rows mean the orchestrator lost track. */
const ONLINE_GRACE_MS = 3 * 60_000;

const STATUS_HELP = {
  quarantined:
    "Paused by automated hardware/throughput verification. Check the reason below or contact support if this is a false positive.",
  offline: "Host agent is not currently connected.",
  verified: "Benchmarked and eligible for buyer traffic.",
  verifying: "Running automated throughput and model verification. Buyer traffic starts once it passes.",
} as const;

function status(n: NodeRow) {
  if (n.quarantined) return <Badge tone="red" title={STATUS_HELP.quarantined}>quarantined</Badge>;
  const live = n.online && n.last_seen_at && Date.now() - new Date(n.last_seen_at).getTime() < ONLINE_GRACE_MS;
  if (!live) return <Badge title={STATUS_HELP.offline}>offline</Badge>;
  return n.verified ? (
    <Badge tone="green" title={STATUS_HELP.verified}>online · verified</Badge>
  ) : (
    <Badge tone="amber" title={STATUS_HELP.verifying}>online · verifying</Badge>
  );
}

type SearchParams = Promise<{ converted?: string | string[] }>;

export default async function HostPage({ searchParams }: { searchParams: SearchParams }) {
  // Only the page is public: host data is queried for a signed-in user only, and under RLS.
  const user = await currentUser();
  return user ? <HostDashboard userId={user.id} searchParams={searchParams} /> : <PublicHostPage />;
}

const GLANCE = [
  "Outbound connection only: no open ports, no router changes",
  "Four message types; no remote commands, file access or model downloads",
  "No files or telemetry leave the machine",
];

function PublicHostPage() {
  return (
    <div className="space-y-12">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Host a node</h1>
        <p className="mt-1 max-w-2xl text-sm text-zinc-400">
          Run a small open-source agent next to Ollama or another local model server, and sell inference from your Mac or GPU when you are
          not using it. Read what it does first; every answer below links the source file it describes.
        </p>
        <GridStatusPill className="mt-4" />
        <ul className="mt-4 flex flex-wrap gap-2">
          {GLANCE.map((g) => (
            <li key={g}>
              <a href="#security" className="inline-block rounded-md border border-zinc-800 bg-zinc-900/50 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-700">
                {g}
              </a>
            </li>
          ))}
        </ul>
      </div>
      <SetupGuide repoUrl={AGENT_REPO_URL} wsUrl={ORCHESTRATOR_WS_URL} tokenSlot={null} />
      <SecurityFaq repoUrl={AGENT_REPO_URL} wsUrl={ORCHESTRATOR_WS_URL} />
      <FoundingHostBeta signedIn={false} contactUrl={HOST_CONTACT_URL} />
    </div>
  );
}

async function HostDashboard({ userId, searchParams }: { userId: string; searchParams: SearchParams }) {
  const supabase = await createClient();
  const converted = (await searchParams).converted;
  const [nodesRes, statsRes, tokensRes, earningsRes] = await Promise.all([
    supabase
      .from("nodes")
      .select("id, name, online, last_seen_at, verified, quarantined, quarantine_reason, hardware, models, tps")
      .order("created_at", { ascending: true }),
    supabase.from("host_node_stats").select("node_id, jobs, prompt_tokens, completion_tokens, payout_microcents"),
    supabase
      .from("join_tokens")
      .select("id, token_prefix, label, created_at, expires_at, revoked_at, last_used_at, use_count")
      .order("created_at", { ascending: false })
      .limit(20),
    supabase.rpc("host_earnings"),
  ]);
  const earningsRow = (Array.isArray(earningsRes.data) ? earningsRes.data[0] : earningsRes.data) as
    | { earned_microcents: number | string; converted_microcents: number | string; available_microcents: number | string }
    | undefined;
  const available = Number(earningsRow?.available_microcents ?? 0);
  const convertedTotal = Number(earningsRow?.converted_microcents ?? 0);
  const bonusPct = Math.round(HOST_CREDIT_BONUS * 100);
  const error = nodesRes.error ?? statsRes.error ?? tokensRes.error;
  const nodes = (nodesRes.data ?? []) as NodeRow[];
  const stats = new Map(((statsRes.data ?? []) as StatRow[]).map((s) => [s.node_id, s]));
  const tokens = (tokensRes.data ?? []) as TokenRow[];

  const totals = [...stats.values()].reduce(
    (t, s) => ({ tokens: t.tokens + Number(s.prompt_tokens) + Number(s.completion_tokens), jobs: t.jobs + Number(s.jobs), payout: t.payout + Number(s.payout_microcents) }),
    { tokens: 0, jobs: 0, payout: 0 },
  );
  const onlineCount = nodes.filter((n) => n.online && !n.quarantined).length;

  return (
    <div className="space-y-10">
      <AutoRefresh ms={10_000} />
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Host dashboard</h1>
        <p className="mt-1 text-sm text-zinc-500">Connect machines, watch them serve, track what you have earned. Refreshes every 10 s.</p>
        <GridStatusPill className="mt-3" />
      </div>

      {error ? <Notice tone="red">Could not load your data: {error.message}. Has supabase/migrations/001_init.sql been applied?</Notice> : null}

      <div className="grid gap-4 sm:grid-cols-4">
        <Stat label="Machines" value={nodes.length} hint={`${onlineCount} online`} />
        <Stat label="Jobs served" value={fmtInt(totals.jobs)} />
        <Stat label="Tokens served" value={fmtInt(totals.tokens)} hint="prompt + completion" />
        <Stat label="Estimated earnings" value={formatUsd(totals.payout)} hint="accrued from paid credit" />
      </div>

      <section>
        <SectionTitle
          title="Use your earnings"
          subtitle={`Take them as API credit with a ${bonusPct}% bonus, now. Cash payouts (Stripe Connect, ${formatUsd(MIN_CASH_PAYOUT_MICROCENTS)} minimum) are not live yet.`}
        />
        {converted === "error" ? <Notice tone="red">Could not convert your earnings. Has supabase/migrations/005_host_earnings.sql been applied?</Notice> : null}
        {typeof converted === "string" && converted !== "error" && Number(converted) > 0 ? (
          <Notice tone="green">Added {formatUsd(Number(converted))} of API credit to your account. Spend it from the API dashboard.</Notice>
        ) : null}
        {earningsRes.error ? (
          <Notice tone="red">Could not load your earnings: {earningsRes.error.message}. Has supabase/migrations/005_host_earnings.sql been applied?</Notice>
        ) : (
          <Card className="mt-3 flex flex-wrap items-center justify-between gap-4 p-5">
            <div>
              <div className="text-sm text-zinc-400">Available to convert</div>
              <div className="text-2xl font-semibold tabular-nums text-zinc-100">{formatUsd(available)}</div>
              <div className="mt-1 text-xs text-zinc-500">
                Becomes {formatUsd(available + Math.floor(available * HOST_CREDIT_BONUS))} of API credit
                {convertedTotal > 0 ? ` · ${formatUsd(convertedTotal)} converted so far` : ""}. The bonus part can be spent but is not paid out again.
              </div>
            </div>
            {available > 0 ? (
              <form action={convertEarnings}>
                <SubmitButton pendingText="Converting…">Convert to API credit (+{bonusPct}%)</SubmitButton>
              </form>
            ) : null}
          </Card>
        )}
      </section>

      <ReferralLink link={referralLink(SITE_URL, referralCodeFor(userId))} />

      <SetupGuide
        repoUrl={AGENT_REPO_URL}
        wsUrl={ORCHESTRATOR_WS_URL}
        tokenSlot={<JoinTokenPanel orchestratorWsUrl={ORCHESTRATOR_WS_URL} repoUrl={AGENT_REPO_URL} />}
      />

      <section>
        <SectionTitle title="Your machines" />
        <Card className="overflow-x-auto">
          {nodes.length === 0 ? (
            <Empty>No machines yet. Follow the three setup steps above.</Empty>
          ) : (
            <table className="w-full">
              <thead className="border-b border-zinc-800">
                <tr>
                  <th className={th}>Machine</th>
                  <th className={th}>Hardware</th>
                  <th className={th}>Models</th>
                  <th className={th}>Status</th>
                  <th className={th}>Last seen</th>
                  <th className={`${th} text-right`}>Tokens</th>
                  <th className={`${th} text-right`}>Earned</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => {
                  const s = stats.get(n.id);
                  const hw = n.hardware;
                  return (
                    <tr key={n.id} className="border-b border-zinc-800/60 last:border-0">
                      <td className={td}>
                        <div className="font-medium text-zinc-100">{n.name ?? "unnamed"}</div>
                        <div className="font-mono text-xs text-zinc-500">{n.id}</div>
                      </td>
                      <td className={td}>
                        <div>{hw?.chip ?? hw?.cpuModel ?? "unknown"}</div>
                        <div className="text-xs text-zinc-500">
                          {hw ? `${Math.round(hw.totalMemBytes / 1024 ** 3)} GB RAM` : ""}
                          {hw?.gpus?.length ? ` · ${hw.gpus.map((g) => g.name).join(", ")}` : ""}
                        </div>
                      </td>
                      <td className={td}>
                        <div className="flex flex-wrap gap-1">
                          {(n.models ?? []).map((m) => (
                            <span key={m.id} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-300">
                              {m.id}
                              {n.tps?.[m.id] ? <span className="text-zinc-500"> · {n.tps[m.id]!.toFixed(0)} tok/s</span> : null}
                              {m.tools ? (
                                <span className="text-sky-400/80" title="Offered for tool calling (coding agents)">
                                  {" "}
                                  · tools
                                </span>
                              ) : null}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className={td}>
                        {status(n)}
                        {n.quarantined && n.quarantine_reason ? <div className="mt-1 max-w-56 text-xs text-red-400/80">{n.quarantine_reason}</div> : null}
                      </td>
                      <td className={`${td} whitespace-nowrap text-zinc-500`}>{timeAgo(n.last_seen_at)}</td>
                      <td className={`${td} text-right tabular-nums`}>{fmtInt(Number(s?.prompt_tokens ?? 0) + Number(s?.completion_tokens ?? 0))}</td>
                      <td className={`${td} text-right tabular-nums`}>{formatUsd(Number(s?.payout_microcents ?? 0))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </section>

      <section>
        <SectionTitle title="Join tokens" subtitle="Revoking a token stops new enrollments; already-connected machines keep working." />
        <Card className="overflow-x-auto">
          {tokens.length === 0 ? (
            <Empty>No join tokens yet.</Empty>
          ) : (
            <table className="w-full">
              <thead className="border-b border-zinc-800">
                <tr>
                  <th className={th}>Label</th>
                  <th className={th}>Token</th>
                  <th className={th}>Created</th>
                  <th className={th}>Used</th>
                  <th className={th}>Status</th>
                  <th className={th} />
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => {
                  const expired = t.expires_at !== null && new Date(t.expires_at) < new Date();
                  return (
                    <tr key={t.id} className="border-b border-zinc-800/60 last:border-0">
                      <td className={td}>{t.label}</td>
                      <td className={`${td} font-mono text-xs`}>{t.token_prefix}…</td>
                      <td className={`${td} text-zinc-500`}>{timeAgo(t.created_at)}</td>
                      <td className={`${td} text-zinc-500`}>
                        {t.use_count}× {t.last_used_at ? `· ${timeAgo(t.last_used_at)}` : ""}
                      </td>
                      <td className={td}>{t.revoked_at ? <Badge tone="red">revoked</Badge> : expired ? <Badge>expired</Badge> : <Badge tone="green">active</Badge>}</td>
                      <td className={`${td} text-right`}>
                        {!t.revoked_at && !expired ? (
                          <form action={revokeJoinToken}>
                            <input type="hidden" name="id" value={t.id} />
                            <SubmitButton variant="danger" pendingText="Revoking…">
                              Revoke
                            </SubmitButton>
                          </form>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </section>

      <SecurityFaq repoUrl={AGENT_REPO_URL} wsUrl={ORCHESTRATOR_WS_URL} />
      <FoundingHostBeta signedIn contactUrl={HOST_CONTACT_URL} />
    </div>
  );
}

/** Signed-in only: the code is the account id. Attribution is recorded now (009_referral_attribution.sql); nothing pays on it yet. */
function ReferralLink({ link }: { link: string }) {
  return (
    <section>
      <SectionTitle title="Share your referral link" subtitle="Bring other hosts and developers to VRAMGrid." />
      <Card className="mt-3 flex items-center gap-3 p-3">
        <code className="min-w-0 flex-1 truncate font-mono text-sm text-zinc-200">{link}</code>
        <CopyButton text={link} label="Copy link" />
      </Card>
      <p className="mt-2 text-xs text-zinc-500">
        Sign-ups within 30 days of opening your link are recorded as your referrals, starting now. They count toward the creator and host
        revenue share planned after the beta; nothing is paid on referrals during the beta.
      </p>
    </section>
  );
}
