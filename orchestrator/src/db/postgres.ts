// Postgres Store (Supabase). Selected automatically when DATABASE_URL is set.
// Schema: supabase/migrations/001_init.sql (applied via the Supabase SQL editor, not by this code).
// Talks to a minimal SqlClient so production uses `pg` and tests use in-process PGlite.
import pg from "pg";
import { readFileSync } from "node:fs";
import type { HardwareInfo, ModelInfo, Usage } from "@p2pai/shared";
import { BATCH_STATUS_AT } from "./store";
import type {
  ApiKeyRecord,
  BatchError,
  BatchFilePurpose,
  BatchFileRecord,
  BatchRecord,
  BatchStatus,
  CreditBalance,
  BenchmarkInput,
  FoundingHostRecord,
  HostPayoutTotals,
  JoinTokenRecord,
  LedgerSummaryRow,
  LedgerWindow,
  NodeEventType,
  NodeRecord,
  RequestRecord,
  RequestStatus,
  Store,
  UsageEntry,
  UsageEntryInput,
} from "./store";

export interface SqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  end(): Promise<void>;
}

export type SslMode = "disable" | "require" | "verify";

/** node-postgres pool. Use Supabase's *Session pooler* URI (IPv4-friendly, free tier). */
export function pgClient(url: string, opts: { ssl: SslMode; caFile?: string; max?: number }): SqlClient {
  const ssl =
    opts.ssl === "disable"
      ? false
      : opts.ssl === "verify"
        ? { rejectUnauthorized: true, ...(opts.caFile ? { ca: readFileSync(opts.caFile, "utf8") } : {}) }
        : { rejectUnauthorized: false }; // encrypted; set DATABASE_SSL=verify + DATABASE_CA_CERT to pin the CA
  // sslmode in the URL would override our ssl object; strip it so DATABASE_SSL is authoritative.
  const u = new URL(url);
  u.searchParams.delete("sslmode");
  const pool = new pg.Pool({ connectionString: u.toString(), ssl, max: opts.max ?? 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
  let ended: Promise<void> | undefined;
  pool.on("error", (err) => console.error("[pg] idle client error", err.message)); // pool reconnects on next query
  return {
    async query(text, params) {
      const r = await pool.query(text, params as unknown[]);
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount ?? 0 };
    },
    end: () => (ended ??= pool.end()), // pg throws on a second end(); shutdown paths may call it twice
  };
}

const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const str = (v: unknown): string | null => (v == null ? null : String(v));
/** jsonb arrives parsed from pg, but tolerate text (e.g. other drivers). */
const jsonb = <T>(v: unknown, fallback: T): T => {
  if (v == null) return fallback;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
};

export class PostgresStore implements Store {
  readonly kind = "postgres" as const;
  constructor(private readonly db: SqlClient) {}

  async init() {
    try {
      await this.db.query("select 1 from public.nodes limit 1");
      await this.db.query("select 1 from public.usage_ledger limit 1");
      await this.db.query("select promo_microcents from public.credit_balances limit 1");
      await this.db.query("select trusted from public.nodes limit 1");
      await this.db.query("select spent_microcents from public.api_keys limit 1");
      await this.db.query("select 1 from public.batches limit 1");
    } catch (err) {
      throw new Error(
        `Postgres schema missing or unreachable (${err instanceof Error ? err.message : String(err)}). ` +
          "Run every file in supabase/migrations/ (001_init.sql first, then the rest in order) in the Supabase SQL editor and check DATABASE_URL.",
      );
    }
  }

  async close() {
    await this.db.end();
  }

  async ping() {
    await this.db.query("select 1");
  }

  private async one(sql: string, params: unknown[] = []) {
    return (await this.db.query(sql, params)).rows[0];
  }

  private toNode(r: Record<string, unknown>): NodeRecord {
    return {
      id: String(r.id),
      userId: str(r.user_id),
      secretHash: String(r.secret_hash),
      name: str(r.name),
      createdAt: iso(r.created_at)!,
      lastSeenAt: iso(r.last_seen_at),
      online: r.online === true,
      agentVersion: str(r.agent_version),
      hardware: jsonb<HardwareInfo | null>(r.hardware, null),
      models: jsonb<ModelInfo[]>(r.models, []),
      verified: r.verified === true,
      verifiedAt: iso(r.verified_at),
      quarantined: r.quarantined === true,
      quarantineReason: str(r.quarantine_reason),
      trusted: r.trusted === true,
      tps: jsonb<Record<string, number>>(r.tps, {}),
    };
  }

  // ── Nodes ──
  async getNode(id: string) {
    const r = await this.one("select * from public.nodes where id = $1", [id]);
    return r ? this.toNode(r) : null;
  }
  async createNode(n: { id: string; userId: string | null; secretHash: string; name: string | null }) {
    await this.db.query("insert into public.nodes (id, user_id, secret_hash, name) values ($1, $2, $3, $4)", [n.id, n.userId, n.secretHash, n.name]);
  }
  async recordNodeConnect(id: string, n: { name: string | null; agentVersion: string; hardware: HardwareInfo; models: ModelInfo[] }) {
    // A changed hardware claim invalidates prior verification and throughput history (one statement, no race).
    await this.db.query(
      `update public.nodes set
         name = coalesce($2, name), agent_version = $3, models = $5::jsonb, online = true, last_seen_at = now(),
         verified = case when hardware is not null and hardware <> $4::jsonb then false else verified end,
         tps      = case when hardware is not null and hardware <> $4::jsonb then '{}'::jsonb else tps end,
         hardware = $4::jsonb
       where id = $1`,
      [id, n.name, n.agentVersion, JSON.stringify(n.hardware), JSON.stringify(n.models)],
    );
  }
  async updateNodeModels(id: string, models: ModelInfo[]) {
    await this.db.query("update public.nodes set models = $2::jsonb where id = $1", [id, JSON.stringify(models)]);
  }
  async touchNode(id: string) {
    await this.db.query("update public.nodes set last_seen_at = now() where id = $1", [id]);
  }
  async setNodeOnline(id: string, online: boolean) {
    await this.db.query("update public.nodes set online = $2, last_seen_at = now() where id = $1", [id, online]);
  }
  async setNodeVerified(id: string, verified: boolean) {
    await this.db.query("update public.nodes set verified = $2, verified_at = case when $2 then now() else null end where id = $1", [id, verified]);
  }
  async setNodeQuarantine(id: string, quarantined: boolean, reason: string | null) {
    await this.db.query("update public.nodes set quarantined = $2, quarantine_reason = $3 where id = $1", [id, quarantined, reason]);
  }
  async setNodeTrusted(id: string, trusted: boolean) {
    await this.db.query("update public.nodes set trusted = $2 where id = $1", [id, trusted]);
  }
  async setNodeTps(id: string, model: string, tps: number) {
    // EMA computed in SQL so concurrent updates can't clobber each other's models.
    await this.db.query(
      `update public.nodes set tps = jsonb_set(tps, array[$2::text],
         to_jsonb(case when tps ? $2 then (tps->>$2)::double precision * 0.7 + $3::double precision * 0.3 else $3::double precision end))
       where id = $1`,
      [id, model, tps],
    );
  }
  async listNodes() {
    return (await this.db.query("select * from public.nodes order by created_at")).rows.map((r) => this.toNode(r));
  }
  async markAllNodesOffline() {
    return (await this.db.query("update public.nodes set online = false where online")).rowCount;
  }
  async addNodeEvent(nodeId: string, type: NodeEventType, detail?: Record<string, unknown>) {
    await this.db.query("insert into public.node_events (node_id, type, detail) values ($1, $2, $3::jsonb)", [nodeId, type, detail ? JSON.stringify(detail) : null]);
  }
  async listNodeEvents(nodeId: string, limit: number) {
    const { rows } = await this.db.query("select type, detail, created_at from public.node_events where node_id = $1 order by id desc limit $2", [nodeId, limit]);
    return rows.map((r) => ({ type: String(r.type), detail: jsonb<unknown>(r.detail, null), createdAt: iso(r.created_at)! }));
  }
  async addBenchmark(b: BenchmarkInput) {
    await this.db.query(
      "insert into public.benchmarks (node_id, model, passed, reason, tps, ttft_ms, ceiling_tps) values ($1, $2, $3, $4, $5, $6, $7)",
      [b.nodeId, b.model, b.passed, b.reason, b.tps, b.ttftMs, b.ceilingTps],
    );
  }

  // ── Join tokens ──
  async createJoinToken(t: { id: string; userId: string; hash: string; prefix: string; label: string; expiresAt: string | null }) {
    await this.db.query(
      "insert into public.join_tokens (id, user_id, token_hash, token_prefix, label, expires_at) values ($1, $2, $3, $4, $5, $6)",
      [t.id, t.userId, t.hash, t.prefix, t.label, t.expiresAt],
    );
  }
  async findActiveJoinTokenByHash(hash: string): Promise<JoinTokenRecord | null> {
    const r = await this.one(
      "select * from public.join_tokens where token_hash = $1 and revoked_at is null and (expires_at is null or expires_at > now())",
      [hash],
    );
    return r
      ? { id: String(r.id), userId: String(r.user_id), label: String(r.label), prefix: String(r.token_prefix), createdAt: iso(r.created_at)!, expiresAt: iso(r.expires_at), revoked: false }
      : null;
  }
  async markJoinTokenUsed(id: string) {
    await this.db.query("update public.join_tokens set use_count = use_count + 1, last_used_at = now() where id = $1", [id]);
  }
  async joinTokenExists(hash: string) {
    return !!(await this.one("select 1 from public.join_tokens where token_hash = $1", [hash]));
  }

  // ── API keys ──
  async createApiKey(k: { id: string; userId: string; hash: string; prefix: string; label: string }) {
    await this.db.query("insert into public.api_keys (id, user_id, key_hash, key_prefix, label) values ($1, $2, $3, $4, $5)", [k.id, k.userId, k.hash, k.prefix, k.label]);
  }
  async findApiKeyByHash(hash: string): Promise<ApiKeyRecord | null> {
    return this.toApiKey(await this.one("select * from public.api_keys where key_hash = $1", [hash]));
  }
  async getApiKey(id: string): Promise<ApiKeyRecord | null> {
    return this.toApiKey(await this.one("select * from public.api_keys where id = $1", [id]));
  }
  private toApiKey(r: Record<string, unknown> | undefined): ApiKeyRecord | null {
    return r
      ? {
          id: String(r.id),
          userId: String(r.user_id),
          label: String(r.label),
          prefix: String(r.key_prefix),
          createdAt: iso(r.created_at)!,
          revoked: r.revoked_at != null,
          spendLimitMicrocents: r.spend_limit_microcents == null ? null : Number(r.spend_limit_microcents),
          spentMicrocents: Number(r.spent_microcents ?? 0),
        }
      : null;
  }
  async setApiKeySpendLimit(id: string, limitMicrocents: number | null) {
    await this.db.query("update public.api_keys set spend_limit_microcents = $2 where id = $1", [id, limitMicrocents]);
  }
  async touchApiKey(id: string) {
    // Throttled in SQL: at most one write per key per minute.
    await this.db.query("update public.api_keys set last_used_at = now() where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')", [id]);
  }
  async apiKeyExists(hash: string) {
    return !!(await this.one("select 1 from public.api_keys where key_hash = $1", [hash]));
  }

  // ── Requests & usage ──
  async createRequest(r: { id: string; apiKeyId: string | null; userId: string | null; model: string; stream: boolean }) {
    await this.db.query(
      "insert into public.requests (id, api_key_id, user_id, model, stream, status) values ($1, $2, $3, $4, $5, 'running')",
      [r.id, r.apiKeyId, r.userId, r.model, r.stream],
    );
  }
  async finishRequest(id: string, r: { status: RequestStatus; attempts: number; usage: Usage; costMicrocents: number; error: string | null }) {
    await this.db.query(
      `update public.requests set status = $2, attempts = $3, prompt_tokens = $4, completion_tokens = $5,
         cost_microcents = $6, error = $7, finished_at = now() where id = $1`,
      [id, r.status, r.attempts, r.usage.promptTokens, r.usage.completionTokens, r.costMicrocents, r.error],
    );
  }
  async abortRunningRequests() {
    return (await this.db.query("update public.requests set status = 'aborted', error = 'orchestrator restarted', finished_at = now() where status = 'running'")).rowCount;
  }
  async listRequests(limit: number): Promise<RequestRecord[]> {
    const { rows } = await this.db.query("select * from public.requests order by created_at desc limit $1", [limit]);
    return rows.map((r) => ({
      id: String(r.id),
      apiKeyId: str(r.api_key_id),
      userId: str(r.user_id),
      model: String(r.model),
      stream: r.stream === true,
      status: r.status as RequestStatus,
      attempts: Number(r.attempts),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      costMicrocents: Number(r.cost_microcents),
      error: str(r.error),
      createdAt: iso(r.created_at)!,
      finishedAt: iso(r.finished_at),
    }));
  }
  async addUsageEntry(e: UsageEntryInput) {
    await this.db.query(
      `insert into public.usage_ledger (request_id, kind, status, model, node_id, host_user_id, api_key_id, buyer_user_id, partial,
         reported_prompt_tokens, reported_completion_tokens, prompt_tokens, completion_tokens,
         cost_microcents, payout_microcents, duration_ms, tps, error)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        e.requestId, e.kind, e.status, e.model, e.nodeId, e.hostUserId, e.apiKeyId, e.buyerUserId, e.partial,
        e.reported?.promptTokens ?? null, e.reported?.completionTokens ?? null, e.credited.promptTokens, e.credited.completionTokens,
        e.costMicrocents, e.payoutMicrocents, Math.round(e.durationMs), e.tps, e.error,
      ],
    );
  }
  async listUsageEntries(requestId: string): Promise<UsageEntry[]> {
    const { rows } = await this.db.query("select * from public.usage_ledger where request_id = $1 order by id", [requestId]);
    return rows.map((r) => ({
      requestId: String(r.request_id),
      kind: r.kind as UsageEntry["kind"],
      status: r.status as UsageEntry["status"],
      model: String(r.model),
      nodeId: str(r.node_id),
      hostUserId: str(r.host_user_id),
      apiKeyId: str(r.api_key_id),
      buyerUserId: str(r.buyer_user_id),
      partial: r.partial === true,
      reported: r.reported_completion_tokens == null ? null : { promptTokens: Number(r.reported_prompt_tokens), completionTokens: Number(r.reported_completion_tokens) },
      credited: { promptTokens: Number(r.prompt_tokens), completionTokens: Number(r.completion_tokens) },
      costMicrocents: Number(r.cost_microcents),
      payoutMicrocents: Number(r.payout_microcents),
      durationMs: Number(r.duration_ms),
      tps: r.tps == null ? null : Number(r.tps),
      error: str(r.error),
      createdAt: iso(r.created_at)!,
    }));
  }
  // ── Credit ──
  async getCreditBalance(userId: string): Promise<CreditBalance | null> {
    const r = await this.one("select balance_microcents, promo_microcents from public.credit_balances where user_id = $1", [userId]);
    return r ? { balanceMicrocents: Number(r.balance_microcents), promoMicrocents: Number(r.promo_microcents) } : null;
  }
  async debitCredits(userId: string, microcents: number, apiKeyId?: string | null): Promise<CreditBalance | null> {
    // One statement, so it is atomic without a transaction (the pool may hand out any connection).
    // `for update` makes concurrent debits of one buyer queue, and each sees the balance the previous one left.
    const r = await this.one(
      `with prev as (
         select user_id, balance_microcents, promo_microcents from public.credit_balances where user_id = $1 for update
       ), upd as (
         update public.credit_balances b
            set balance_microcents = b.balance_microcents - $2::bigint,
                promo_microcents   = greatest(b.promo_microcents - $2::bigint, 0),
                updated_at         = now()
           from prev where b.user_id = prev.user_id
         returning b.user_id
       ), spent as (
         -- Runs only if the balance was debited (joins upd), in the same statement.
         update public.api_keys k set spent_microcents = k.spent_microcents + $2::bigint
           from upd where k.id = $3::text and k.user_id = upd.user_id
         returning k.id
       )
       select prev.balance_microcents, prev.promo_microcents from prev join upd using (user_id)`,
      [userId, microcents, apiKeyId ?? null],
    );
    return r ? { balanceMicrocents: Number(r.balance_microcents), promoMicrocents: Number(r.promo_microcents) } : null;
  }

  // ── Batch API ──
  private toBatch(r: Record<string, unknown>): BatchRecord {
    return {
      id: String(r.id),
      userId: String(r.user_id),
      apiKeyId: str(r.api_key_id),
      inputFileId: String(r.input_file_id),
      outputFileId: str(r.output_file_id),
      errorFileId: str(r.error_file_id),
      endpoint: String(r.endpoint),
      completionWindow: String(r.completion_window),
      status: r.status as BatchStatus,
      total: Number(r.total),
      completed: Number(r.completed),
      failed: Number(r.failed),
      cursor: Number(r.cursor),
      metadata: jsonb<Record<string, string> | null>(r.metadata, null),
      errors: jsonb<BatchError[] | null>(r.errors, null),
      createdAt: iso(r.created_at)!,
      expiresAt: iso(r.expires_at)!,
      inProgressAt: iso(r.in_progress_at),
      finalizingAt: iso(r.finalizing_at),
      completedAt: iso(r.completed_at),
      failedAt: iso(r.failed_at),
      expiredAt: iso(r.expired_at),
      cancellingAt: iso(r.cancelling_at),
      cancelledAt: iso(r.cancelled_at),
    };
  }
  async createBatchFile(f: { id: string; userId: string; purpose: BatchFilePurpose; filename: string; content: string }) {
    await this.db.query(
      "insert into public.batch_files (id, user_id, purpose, filename, bytes, content) values ($1, $2, $3, $4, $5, $6)",
      [f.id, f.userId, f.purpose, f.filename, Buffer.byteLength(f.content), f.content],
    );
  }
  async getBatchFile(id: string): Promise<BatchFileRecord | null> {
    const r = await this.one("select id, user_id, purpose, filename, bytes, created_at from public.batch_files where id = $1", [id]);
    return r
      ? { id: String(r.id), userId: String(r.user_id), purpose: r.purpose as BatchFilePurpose, filename: String(r.filename), bytes: Number(r.bytes), createdAt: iso(r.created_at)! }
      : null;
  }
  async getBatchFileContent(id: string) {
    const r = await this.one("select content from public.batch_files where id = $1", [id]);
    return r ? String(r.content) : null;
  }
  async deleteBatchFile(id: string) {
    await this.db.query("delete from public.batch_files where id = $1", [id]);
  }
  async batchStorageBytes(userId: string) {
    return Number((await this.one("select coalesce(sum(bytes), 0)::bigint as n from public.batch_files where user_id = $1", [userId]))?.n ?? 0);
  }
  async createBatch(b: Parameters<Store["createBatch"]>[0]) {
    await this.db.query(
      `insert into public.batches (id, user_id, api_key_id, input_file_id, output_file_id, error_file_id, endpoint, completion_window,
         status, total, metadata, expires_at, in_progress_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'in_progress', $9, $10, $11, now())`,
      [b.id, b.userId, b.apiKeyId, b.inputFileId, b.outputFileId, b.errorFileId, b.endpoint, b.completionWindow, b.total,
        b.metadata ? JSON.stringify(b.metadata) : null, b.expiresAt],
    );
  }
  async getBatch(id: string) {
    const r = await this.one("select * from public.batches where id = $1", [id]);
    return r ? this.toBatch(r) : null;
  }
  async listBatches(userId: string, limit: number) {
    const { rows } = await this.db.query("select * from public.batches where user_id = $1 order by created_at desc, id desc limit $2", [userId, limit]);
    return rows.map((r) => this.toBatch(r));
  }
  async listActiveBatches() {
    const { rows } = await this.db.query("select * from public.batches where status in ('in_progress', 'cancelling') order by created_at, id");
    return rows.map((r) => this.toBatch(r));
  }
  async setBatchStatus(id: string, status: BatchStatus, extra: Parameters<Store["setBatchStatus"]>[2] = {}) {
    const col = BATCH_STATUS_AT[status];
    const sets = ["status = $2"];
    const args: unknown[] = [id, status];
    const add = (sql: string, v: unknown) => {
      args.push(v);
      sets.push(`${sql} = $${args.length}`);
    };
    if (col) sets.push(`${col} = now()`);
    if (extra.errors !== undefined) add("errors", extra.errors ? JSON.stringify(extra.errors) : null);
    if (extra.outputFileId !== undefined) add("output_file_id", extra.outputFileId);
    if (extra.errorFileId !== undefined) add("error_file_id", extra.errorFileId);
    let where = "id = $1";
    if (extra.onlyFrom?.length) {
      args.push(extra.onlyFrom);
      where += ` and status = any($${args.length}::text[])`;
    }
    const r = await this.db.query(`update public.batches set ${sets.join(", ")} where ${where}`, args);
    return r.rowCount > 0;
  }
  async recordBatchLine(id: string, r: { cursor: number; ok: boolean; line: string }) {
    // One statement, so the cursor and the appended line commit together (the pool has no shared transaction).
    await this.db.query(
      `with b as (
         update public.batches
            set cursor = $2, completed = completed + $3, failed = failed + $4
          where id = $1
         returning case when $5 then output_file_id else error_file_id end as file_id
       )
       update public.batch_files f set content = f.content || $6, bytes = f.bytes + octet_length($6) from b where f.id = b.file_id`,
      [id, r.cursor, r.ok ? 1 : 0, r.ok ? 0 : 1, r.ok, r.line + "\n"],
    );
  }
  async purgeBatchData(beforeIso: string) {
    const a = await this.db.query("delete from public.batches where created_at < $1 and status not in ('in_progress', 'cancelling')", [beforeIso]);
    const b = await this.db.query(
      `delete from public.batch_files where created_at < $1
         and id not in (select input_file_id from public.batches where status in ('in_progress', 'cancelling'))`,
      [beforeIso],
    );
    return a.rowCount + b.rowCount;
  }

  async ledgerSummary(): Promise<LedgerSummaryRow[]> {
    const { rows } = await this.db.query(
      `select l.node_id, n.name, n.user_id,
         count(*) filter (where l.kind = 'inference')                                as jobs,
         count(*) filter (where l.kind = 'inference' and l.partial)                  as partial_jobs,
         coalesce(sum(l.prompt_tokens) filter (where l.kind = 'inference'), 0)       as prompt_tokens,
         coalesce(sum(l.completion_tokens) filter (where l.kind = 'inference'), 0)   as completion_tokens,
         coalesce(sum(l.payout_microcents), 0)                                       as payout,
         count(*) filter (where l.kind = 'benchmark')                                as bench_jobs,
         max(l.created_at)                                                           as last_at
       from public.usage_ledger l left join public.nodes n on n.id = l.node_id
       where l.node_id is not null
       group by l.node_id, n.name, n.user_id
       order by completion_tokens desc`,
    );
    // count()/sum(bigint) come back as strings from pg (int8/numeric) — normalize.
    return rows.map((r) => ({
      nodeId: String(r.node_id),
      nodeName: str(r.name),
      hostUserId: str(r.user_id),
      jobs: Number(r.jobs),
      partialJobs: Number(r.partial_jobs),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      payoutMicrocents: Number(r.payout),
      benchmarkJobs: Number(r.bench_jobs),
      lastEntryAt: iso(r.last_at),
    }));
  }

  // ── Founding Host Beta ──
  async listFoundingHosts(limit: number): Promise<FoundingHostRecord[]> {
    const { rows } = await this.db.query(
      `select n.user_id, min(b.created_at) as claimed_at
       from public.benchmarks b join public.nodes n on n.id = b.node_id
       where b.passed and not n.quarantined and n.user_id is not null
       group by n.user_id order by claimed_at, n.user_id limit $1`,
      [Math.max(0, Math.floor(limit))],
    );
    return rows.map((r) => ({ userId: String(r.user_id), claimedAt: iso(r.claimed_at)! }));
  }
  async hostPayoutTotals(userIds: string[], window: LedgerWindow): Promise<HostPayoutTotals[]> {
    if (userIds.length === 0) return [];
    const { rows } = await this.db.query(
      `select l.host_user_id,
         count(*)                                                                       as paid_attempts,
         coalesce(sum(l.payout_microcents) filter (where r.model like '_%:trusted'), 0)  as trusted_payout,
         coalesce(sum(l.payout_microcents) filter (where r.model is null or r.model not like '_%:trusted'), 0) as standard_payout,
         count(*) filter (where r.id is null)                                           as unknown_route
       from public.usage_ledger l left join public.requests r on r.id = l.request_id
       where l.kind = 'inference' and l.payout_microcents > 0
         and l.host_user_id::text = any($1::text[])
         and ($2::timestamptz is null or l.created_at >= $2::timestamptz)
         and ($3::timestamptz is null or l.created_at < $3::timestamptz)
       group by l.host_user_id order by l.host_user_id`,
      [userIds, window.since, window.until],
    );
    // count()/sum(bigint) come back as strings from pg (int8/numeric) — normalize.
    return rows.map((r) => ({
      userId: String(r.host_user_id),
      paidAttempts: Number(r.paid_attempts),
      standardPayoutMicrocents: Number(r.standard_payout),
      trustedPayoutMicrocents: Number(r.trusted_payout),
      unknownRoutePaidAttempts: Number(r.unknown_route),
    }));
  }
}
