// SQLite Store using Node's built-in `node:sqlite` (no native deps, $0). Used for local dev and
// tests. Mirrors supabase/migrations/001_init.sql (minus auth/RLS, which are Postgres-only).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import type { HardwareInfo, ModelInfo, Usage } from "@p2pai/shared";

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
const json = (v: unknown) => JSON.stringify(v);
const parse = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};
const str = (v: unknown) => (v == null ? null : String(v));

const TABLES = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  secret_hash TEXT NOT NULL,
  name TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  online INTEGER NOT NULL DEFAULT 0,
  agent_version TEXT,
  hardware_json TEXT,
  models_json TEXT NOT NULL DEFAULT '[]',
  verified INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT,
  quarantined INTEGER NOT NULL DEFAULT 0,
  quarantine_reason TEXT,
  tps_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS node_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  type TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS benchmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  model TEXT NOT NULL,
  passed INTEGER NOT NULL,
  reason TEXT,
  tps REAL,
  ttft_ms REAL,
  ceiling_tps REAL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS join_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  api_key_id TEXT,
  user_id TEXT,
  model TEXT NOT NULL,
  stream INTEGER NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_microcents INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  model TEXT NOT NULL,
  node_id TEXT,
  host_user_id TEXT,
  api_key_id TEXT,
  buyer_user_id TEXT,
  partial INTEGER NOT NULL,
  reported_prompt_tokens INTEGER,
  reported_completion_tokens INTEGER,
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  cost_microcents INTEGER NOT NULL,
  payout_microcents INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  tps REAL,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batch_files (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  filename TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  api_key_id TEXT,
  input_file_id TEXT NOT NULL,
  output_file_id TEXT,
  error_file_id TEXT,
  endpoint TEXT NOT NULL,
  completion_window TEXT NOT NULL,
  status TEXT NOT NULL,
  total INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  errors_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  in_progress_at TEXT,
  finalizing_at TEXT,
  completed_at TEXT,
  failed_at TEXT,
  expired_at TEXT,
  cancelling_at TEXT,
  cancelled_at TEXT
);
CREATE TABLE IF NOT EXISTS credit_balances (
  user_id TEXT PRIMARY KEY,
  balance_microcents INTEGER NOT NULL DEFAULT 0,
  promo_microcents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`;

/** Columns added in Phase 2 — applied to dev databases created by Phase 1. */
const PHASE2_COLUMNS: Record<string, Record<string, string>> = {
  nodes: { user_id: "TEXT", trusted: "INTEGER NOT NULL DEFAULT 0" },
  api_keys: {
    user_id: "TEXT",
    key_prefix: "TEXT",
    revoked_at: "TEXT",
    last_used_at: "TEXT",
    spend_limit_microcents: "INTEGER",
    spent_microcents: "INTEGER NOT NULL DEFAULT 0",
  },
  requests: { user_id: "TEXT", cost_microcents: "INTEGER NOT NULL DEFAULT 0" },
};

const INDEXES = `
CREATE INDEX IF NOT EXISTS nodes_user ON nodes(user_id);
CREATE INDEX IF NOT EXISTS node_events_node ON node_events(node_id, id);
CREATE INDEX IF NOT EXISTS requests_created ON requests(created_at);
CREATE INDEX IF NOT EXISTS usage_request ON usage_ledger(request_id);
CREATE INDEX IF NOT EXISTS usage_node ON usage_ledger(node_id, created_at);
CREATE INDEX IF NOT EXISTS batches_user ON batches(user_id, created_at);
CREATE INDEX IF NOT EXISTS batches_status ON batches(status, created_at);
`;

export class SqliteStore implements Store {
  readonly kind = "sqlite" as const;
  private db!: DatabaseSync;
  constructor(private readonly file: string) {}

  async init() {
    if (this.file !== ":memory:") mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(TABLES);
    for (const [table, cols] of Object.entries(PHASE2_COLUMNS)) {
      const have = new Set(this.all(`PRAGMA table_info(${table})`).map((r) => String(r.name)));
      for (const [col, type] of Object.entries(cols)) {
        if (!have.has(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
    this.db.exec(INDEXES);
  }

  async close() {
    if (this.db.isOpen) this.db.close();
  }

  async ping() {
    this.db.prepare("select 1").get();
  }

  private get(sql: string, ...args: unknown[]): Row | undefined {
    return this.db.prepare(sql).get(...(args as never[])) as Row | undefined;
  }
  private all(sql: string, ...args: unknown[]): Row[] {
    return this.db.prepare(sql).all(...(args as never[])) as Row[];
  }
  private run(sql: string, ...args: unknown[]) {
    return this.db.prepare(sql).run(...(args as never[]));
  }

  private toNode(r: Row): NodeRecord {
    return {
      id: String(r.id),
      userId: str(r.user_id),
      secretHash: String(r.secret_hash),
      name: str(r.name),
      createdAt: String(r.created_at),
      lastSeenAt: str(r.last_seen_at),
      online: r.online === 1,
      agentVersion: str(r.agent_version),
      hardware: parse<HardwareInfo | null>(r.hardware_json, null),
      models: parse<ModelInfo[]>(r.models_json, []),
      verified: r.verified === 1,
      verifiedAt: str(r.verified_at),
      quarantined: r.quarantined === 1,
      quarantineReason: str(r.quarantine_reason),
      trusted: r.trusted === 1,
      tps: parse<Record<string, number>>(r.tps_json, {}),
    };
  }

  // ── Nodes ──
  async getNode(id: string) {
    const r = this.get("SELECT * FROM nodes WHERE id = ?", id);
    return r ? this.toNode(r) : null;
  }
  async createNode(n: { id: string; userId: string | null; secretHash: string; name: string | null }) {
    this.run("INSERT INTO nodes (id, user_id, secret_hash, name, created_at) VALUES (?, ?, ?, ?, ?)", n.id, n.userId, n.secretHash, n.name, now());
  }
  async recordNodeConnect(id: string, n: { name: string | null; agentVersion: string; hardware: HardwareInfo; models: ModelInfo[] }) {
    // A changed hardware claim invalidates prior verification and throughput history.
    const prev = await this.getNode(id);
    const hwChanged = prev?.hardware ? json(prev.hardware) !== json(n.hardware) : false;
    this.run(
      `UPDATE nodes SET name = COALESCE(?, name), agent_version = ?, hardware_json = ?, models_json = ?,
         online = 1, last_seen_at = ?, verified = CASE WHEN ? THEN 0 ELSE verified END,
         tps_json = CASE WHEN ? THEN '{}' ELSE tps_json END
       WHERE id = ?`,
      n.name, n.agentVersion, json(n.hardware), json(n.models), now(), hwChanged ? 1 : 0, hwChanged ? 1 : 0, id,
    );
  }
  async updateNodeModels(id: string, models: ModelInfo[]) {
    this.run("UPDATE nodes SET models_json = ? WHERE id = ?", json(models), id);
  }
  async touchNode(id: string) {
    this.run("UPDATE nodes SET last_seen_at = ? WHERE id = ?", now(), id);
  }
  async setNodeOnline(id: string, online: boolean) {
    this.run("UPDATE nodes SET online = ?, last_seen_at = ? WHERE id = ?", online ? 1 : 0, now(), id);
  }
  async setNodeVerified(id: string, verified: boolean) {
    this.run("UPDATE nodes SET verified = ?, verified_at = ? WHERE id = ?", verified ? 1 : 0, verified ? now() : null, id);
  }
  async setNodeQuarantine(id: string, quarantined: boolean, reason: string | null) {
    this.run("UPDATE nodes SET quarantined = ?, quarantine_reason = ? WHERE id = ?", quarantined ? 1 : 0, reason, id);
  }
  async setNodeTrusted(id: string, trusted: boolean) {
    this.run("UPDATE nodes SET trusted = ? WHERE id = ?", trusted ? 1 : 0, id);
  }
  async setNodeTps(id: string, model: string, tps: number) {
    const node = await this.getNode(id);
    if (!node) return;
    // Exponential moving average: smooths noise, adapts to thermal throttling.
    const prev = node.tps[model];
    node.tps[model] = prev === undefined ? tps : prev * 0.7 + tps * 0.3;
    this.run("UPDATE nodes SET tps_json = ? WHERE id = ?", json(node.tps), id);
  }
  async listNodes() {
    return this.all("SELECT * FROM nodes ORDER BY created_at").map((r) => this.toNode(r));
  }
  async markAllNodesOffline() {
    return Number(this.run("UPDATE nodes SET online = 0 WHERE online = 1").changes);
  }
  async addNodeEvent(nodeId: string, type: NodeEventType, detail?: Record<string, unknown>) {
    this.run("INSERT INTO node_events (node_id, type, detail_json, created_at) VALUES (?, ?, ?, ?)", nodeId, type, detail ? json(detail) : null, now());
  }
  async listNodeEvents(nodeId: string, limit: number) {
    return this.all("SELECT type, detail_json, created_at FROM node_events WHERE node_id = ? ORDER BY id DESC LIMIT ?", nodeId, limit).map((r) => ({
      type: String(r.type),
      detail: parse<unknown>(r.detail_json, null),
      createdAt: String(r.created_at),
    }));
  }
  async addBenchmark(b: BenchmarkInput) {
    this.run(
      "INSERT INTO benchmarks (node_id, model, passed, reason, tps, ttft_ms, ceiling_tps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      b.nodeId, b.model, b.passed ? 1 : 0, b.reason, b.tps, b.ttftMs, b.ceilingTps, now(),
    );
  }

  // ── Join tokens ──
  async createJoinToken(t: { id: string; userId: string; hash: string; prefix: string; label: string; expiresAt: string | null }) {
    this.run(
      "INSERT INTO join_tokens (id, user_id, token_hash, token_prefix, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      t.id, t.userId, t.hash, t.prefix, t.label, now(), t.expiresAt,
    );
  }
  async findActiveJoinTokenByHash(hash: string): Promise<JoinTokenRecord | null> {
    const r = this.get(
      "SELECT * FROM join_tokens WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
      hash, now(),
    );
    return r
      ? { id: String(r.id), userId: String(r.user_id), label: String(r.label), prefix: String(r.token_prefix), createdAt: String(r.created_at), expiresAt: str(r.expires_at), revoked: false }
      : null;
  }
  async markJoinTokenUsed(id: string) {
    this.run("UPDATE join_tokens SET use_count = use_count + 1, last_used_at = ? WHERE id = ?", now(), id);
  }
  async joinTokenExists(hash: string) {
    return !!this.get("SELECT 1 FROM join_tokens WHERE token_hash = ?", hash);
  }

  // ── API keys ──
  async createApiKey(k: { id: string; userId: string; hash: string; prefix: string; label: string }) {
    this.run("INSERT INTO api_keys (id, user_id, key_hash, key_prefix, label, created_at) VALUES (?, ?, ?, ?, ?, ?)", k.id, k.userId, k.hash, k.prefix, k.label, now());
  }
  async findApiKeyByHash(hash: string): Promise<ApiKeyRecord | null> {
    return this.toApiKey(this.get("SELECT * FROM api_keys WHERE key_hash = ?", hash));
  }
  async getApiKey(id: string): Promise<ApiKeyRecord | null> {
    return this.toApiKey(this.get("SELECT * FROM api_keys WHERE id = ?", id));
  }
  private toApiKey(r: Row | undefined): ApiKeyRecord | null {
    if (!r || r.user_id == null) return null; // Phase 1 keys without an owner are not usable
    return {
      id: String(r.id),
      userId: String(r.user_id),
      label: String(r.label),
      prefix: String(r.key_prefix ?? ""),
      createdAt: String(r.created_at),
      revoked: r.revoked_at != null,
      spendLimitMicrocents: r.spend_limit_microcents == null ? null : Number(r.spend_limit_microcents),
      spentMicrocents: Number(r.spent_microcents ?? 0),
    };
  }
  async touchApiKey(id: string) {
    this.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", now(), id);
  }
  async apiKeyExists(hash: string) {
    return !!this.get("SELECT 1 FROM api_keys WHERE key_hash = ?", hash);
  }

  // ── Requests & usage ──
  async createRequest(r: { id: string; apiKeyId: string | null; userId: string | null; model: string; stream: boolean }) {
    this.run(
      "INSERT INTO requests (id, api_key_id, user_id, model, stream, status, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?)",
      r.id, r.apiKeyId, r.userId, r.model, r.stream ? 1 : 0, now(),
    );
  }
  async finishRequest(id: string, r: { status: RequestStatus; attempts: number; usage: Usage; costMicrocents: number; error: string | null }) {
    this.run(
      "UPDATE requests SET status = ?, attempts = ?, prompt_tokens = ?, completion_tokens = ?, cost_microcents = ?, error = ?, finished_at = ? WHERE id = ?",
      r.status, r.attempts, r.usage.promptTokens, r.usage.completionTokens, r.costMicrocents, r.error, now(), id,
    );
  }
  async abortRunningRequests() {
    return Number(this.run("UPDATE requests SET status = 'aborted', error = 'orchestrator restarted', finished_at = ? WHERE status = 'running'", now()).changes);
  }
  async listRequests(limit: number): Promise<RequestRecord[]> {
    return this.all("SELECT * FROM requests ORDER BY created_at DESC, rowid DESC LIMIT ?", limit).map((r) => ({
      id: String(r.id),
      apiKeyId: str(r.api_key_id),
      userId: str(r.user_id),
      model: String(r.model),
      stream: r.stream === 1,
      status: r.status as RequestStatus,
      attempts: Number(r.attempts),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      costMicrocents: Number(r.cost_microcents),
      error: str(r.error),
      createdAt: String(r.created_at),
      finishedAt: str(r.finished_at),
    }));
  }
  async addUsageEntry(e: UsageEntryInput) {
    this.run(
      `INSERT INTO usage_ledger (request_id, kind, status, model, node_id, host_user_id, api_key_id, buyer_user_id, partial,
         reported_prompt_tokens, reported_completion_tokens, prompt_tokens, completion_tokens,
         cost_microcents, payout_microcents, duration_ms, tps, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      e.requestId, e.kind, e.status, e.model, e.nodeId, e.hostUserId, e.apiKeyId, e.buyerUserId, e.partial ? 1 : 0,
      e.reported?.promptTokens ?? null, e.reported?.completionTokens ?? null, e.credited.promptTokens, e.credited.completionTokens,
      e.costMicrocents, e.payoutMicrocents, Math.round(e.durationMs), e.tps, e.error, now(),
    );
  }
  async listUsageEntries(requestId: string): Promise<UsageEntry[]> {
    return this.all("SELECT * FROM usage_ledger WHERE request_id = ? ORDER BY id", requestId).map((r) => ({
      requestId: String(r.request_id),
      kind: r.kind as UsageEntry["kind"],
      status: r.status as UsageEntry["status"],
      model: String(r.model),
      nodeId: str(r.node_id),
      hostUserId: str(r.host_user_id),
      apiKeyId: str(r.api_key_id),
      buyerUserId: str(r.buyer_user_id),
      partial: r.partial === 1,
      reported: r.reported_completion_tokens == null ? null : { promptTokens: Number(r.reported_prompt_tokens), completionTokens: Number(r.reported_completion_tokens) },
      credited: { promptTokens: Number(r.prompt_tokens), completionTokens: Number(r.completion_tokens) },
      costMicrocents: Number(r.cost_microcents),
      payoutMicrocents: Number(r.payout_microcents),
      durationMs: Number(r.duration_ms),
      tps: r.tps == null ? null : Number(r.tps),
      error: str(r.error),
      createdAt: String(r.created_at),
    }));
  }
  // ── Credit ──
  async getCreditBalance(userId: string): Promise<CreditBalance | null> {
    const r = this.get("SELECT balance_microcents, promo_microcents FROM credit_balances WHERE user_id = ?", userId);
    return r ? { balanceMicrocents: Number(r.balance_microcents), promoMicrocents: Number(r.promo_microcents) } : null;
  }
  async debitCredits(userId: string, microcents: number, apiKeyId?: string | null): Promise<CreditBalance | null> {
    // node:sqlite is synchronous on one connection, so this read and write cannot interleave with another debit.
    const before = await this.getCreditBalance(userId);
    if (!before) return null;
    this.db.exec("BEGIN");
    try {
      this.run(
        "UPDATE credit_balances SET balance_microcents = balance_microcents - ?, promo_microcents = MAX(promo_microcents - ?, 0), updated_at = ? WHERE user_id = ?",
        microcents, microcents, now(), userId,
      );
      if (apiKeyId) this.run("UPDATE api_keys SET spent_microcents = spent_microcents + ? WHERE id = ?", microcents, apiKeyId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return before;
  }
  async setApiKeySpendLimit(id: string, limitMicrocents: number | null) {
    this.run("UPDATE api_keys SET spend_limit_microcents = ? WHERE id = ?", limitMicrocents, id);
  }
  /**
   * Dev/test only (SQLite has no Stripe and no signup trigger): set a user's balance outright.
   * Postgres balances only go up through credit_user_from_stripe() and the starter grant.
   */
  async setDevCredits(userId: string, c: CreditBalance) {
    this.run(
      `INSERT INTO credit_balances (user_id, balance_microcents, promo_microcents, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET balance_microcents = excluded.balance_microcents, promo_microcents = excluded.promo_microcents, updated_at = excluded.updated_at`,
      userId, c.balanceMicrocents, Math.min(c.promoMicrocents, c.balanceMicrocents), now(),
    );
  }

  // ── Batch API ──
  private toBatch(r: Row): BatchRecord {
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
      metadata: parse<Record<string, string> | null>(r.metadata_json, null),
      errors: parse<BatchError[] | null>(r.errors_json, null),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      inProgressAt: str(r.in_progress_at),
      finalizingAt: str(r.finalizing_at),
      completedAt: str(r.completed_at),
      failedAt: str(r.failed_at),
      expiredAt: str(r.expired_at),
      cancellingAt: str(r.cancelling_at),
      cancelledAt: str(r.cancelled_at),
    };
  }
  async createBatchFile(f: { id: string; userId: string; purpose: BatchFilePurpose; filename: string; content: string }) {
    this.run(
      "INSERT INTO batch_files (id, user_id, purpose, filename, bytes, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      f.id, f.userId, f.purpose, f.filename, Buffer.byteLength(f.content), f.content, now(),
    );
  }
  async getBatchFile(id: string): Promise<BatchFileRecord | null> {
    const r = this.get("SELECT id, user_id, purpose, filename, bytes, created_at FROM batch_files WHERE id = ?", id);
    return r
      ? { id: String(r.id), userId: String(r.user_id), purpose: r.purpose as BatchFilePurpose, filename: String(r.filename), bytes: Number(r.bytes), createdAt: String(r.created_at) }
      : null;
  }
  async getBatchFileContent(id: string) {
    const r = this.get("SELECT content FROM batch_files WHERE id = ?", id);
    return r ? String(r.content) : null;
  }
  async deleteBatchFile(id: string) {
    this.run("DELETE FROM batch_files WHERE id = ?", id);
  }
  async batchStorageBytes(userId: string) {
    return Number(this.get("SELECT COALESCE(SUM(bytes), 0) AS n FROM batch_files WHERE user_id = ?", userId)?.n ?? 0);
  }
  async createBatch(b: Parameters<Store["createBatch"]>[0]) {
    const t = now();
    this.run(
      `INSERT INTO batches (id, user_id, api_key_id, input_file_id, output_file_id, error_file_id, endpoint, completion_window,
         status, total, metadata_json, created_at, expires_at, in_progress_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?)`,
      b.id, b.userId, b.apiKeyId, b.inputFileId, b.outputFileId, b.errorFileId, b.endpoint, b.completionWindow,
      b.total, b.metadata ? json(b.metadata) : null, t, b.expiresAt, t,
    );
  }
  async getBatch(id: string) {
    const r = this.get("SELECT * FROM batches WHERE id = ?", id);
    return r ? this.toBatch(r) : null;
  }
  async listBatches(userId: string, limit: number) {
    return this.all("SELECT * FROM batches WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", userId, limit).map((r) => this.toBatch(r));
  }
  async listActiveBatches() {
    return this.all("SELECT * FROM batches WHERE status IN ('in_progress', 'cancelling') ORDER BY created_at, rowid").map((r) => this.toBatch(r));
  }
  async setBatchStatus(id: string, status: BatchStatus, extra: Parameters<Store["setBatchStatus"]>[2] = {}) {
    const col = BATCH_STATUS_AT[status];
    const sets = ["status = ?"];
    const args: unknown[] = [status];
    if (col) {
      sets.push(`${col} = ?`);
      args.push(now());
    }
    if (extra.errors !== undefined) {
      sets.push("errors_json = ?");
      args.push(extra.errors ? json(extra.errors) : null);
    }
    if (extra.outputFileId !== undefined) {
      sets.push("output_file_id = ?");
      args.push(extra.outputFileId);
    }
    if (extra.errorFileId !== undefined) {
      sets.push("error_file_id = ?");
      args.push(extra.errorFileId);
    }
    let where = "id = ?";
    args.push(id);
    if (extra.onlyFrom?.length) {
      where += ` AND status IN (${extra.onlyFrom.map(() => "?").join(", ")})`;
      args.push(...extra.onlyFrom);
    }
    return Number(this.run(`UPDATE batches SET ${sets.join(", ")} WHERE ${where}`, ...args).changes) > 0;
  }
  async recordBatchLine(id: string, r: { cursor: number; ok: boolean; line: string }) {
    const b = this.get("SELECT output_file_id, error_file_id FROM batches WHERE id = ?", id);
    if (!b) return;
    const fileId = r.ok ? b.output_file_id : b.error_file_id;
    const line = r.line + "\n";
    this.db.exec("BEGIN");
    try {
      this.run(
        `UPDATE batches SET cursor = ?, completed = completed + ?, failed = failed + ? WHERE id = ?`,
        r.cursor, r.ok ? 1 : 0, r.ok ? 0 : 1, id,
      );
      this.run("UPDATE batch_files SET content = content || ?, bytes = bytes + ? WHERE id = ?", line, Buffer.byteLength(line), fileId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  async purgeBatchData(beforeIso: string) {
    const a = Number(this.run("DELETE FROM batches WHERE created_at < ? AND status NOT IN ('in_progress', 'cancelling')", beforeIso).changes);
    const b = Number(
      this.run(
        "DELETE FROM batch_files WHERE created_at < ? AND id NOT IN (SELECT input_file_id FROM batches WHERE status IN ('in_progress', 'cancelling'))",
        beforeIso,
      ).changes,
    );
    return a + b;
  }

  async ledgerSummary(): Promise<LedgerSummaryRow[]> {
    return this.all(
      `SELECT l.node_id, n.name, n.user_id,
         SUM(CASE WHEN l.kind = 'inference' THEN 1 ELSE 0 END) AS jobs,
         SUM(CASE WHEN l.kind = 'inference' AND l.partial = 1 THEN 1 ELSE 0 END) AS partial_jobs,
         SUM(CASE WHEN l.kind = 'inference' THEN l.prompt_tokens ELSE 0 END) AS prompt_tokens,
         SUM(CASE WHEN l.kind = 'inference' THEN l.completion_tokens ELSE 0 END) AS completion_tokens,
         SUM(l.payout_microcents) AS payout,
         SUM(CASE WHEN l.kind = 'benchmark' THEN 1 ELSE 0 END) AS bench_jobs,
         MAX(l.created_at) AS last_at
       FROM usage_ledger l LEFT JOIN nodes n ON n.id = l.node_id
       WHERE l.node_id IS NOT NULL
       GROUP BY l.node_id, n.name, n.user_id ORDER BY completion_tokens DESC`,
    ).map((r) => ({
      nodeId: String(r.node_id),
      nodeName: str(r.name),
      hostUserId: str(r.user_id),
      jobs: Number(r.jobs),
      partialJobs: Number(r.partial_jobs),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      payoutMicrocents: Number(r.payout),
      benchmarkJobs: Number(r.bench_jobs),
      lastEntryAt: str(r.last_at),
    }));
  }

  // ── Founding Host Beta ──
  async listFoundingHosts(limit: number): Promise<FoundingHostRecord[]> {
    return this.all(
      `SELECT n.user_id, MIN(b.created_at) AS claimed_at
       FROM benchmarks b JOIN nodes n ON n.id = b.node_id
       WHERE b.passed = 1 AND n.quarantined = 0 AND n.user_id IS NOT NULL
       GROUP BY n.user_id ORDER BY claimed_at, n.user_id LIMIT ?`,
      Math.max(0, Math.floor(limit)),
    ).map((r) => ({ userId: String(r.user_id), claimedAt: String(r.claimed_at) }));
  }
  async hostPayoutTotals(userIds: string[], window: LedgerWindow): Promise<HostPayoutTotals[]> {
    if (userIds.length === 0) return [];
    // created_at is ISO text written by now(); normalize the bounds so text comparison is time order.
    const since = window.since === null ? null : new Date(window.since).toISOString();
    const until = window.until === null ? null : new Date(window.until).toISOString();
    return this.all(
      `SELECT l.host_user_id,
         COUNT(*) AS paid_attempts,
         SUM(CASE WHEN r.model GLOB '?*:trusted' THEN l.payout_microcents ELSE 0 END) AS trusted_payout,
         SUM(CASE WHEN r.model GLOB '?*:trusted' THEN 0 ELSE l.payout_microcents END) AS standard_payout,
         SUM(CASE WHEN r.id IS NULL THEN 1 ELSE 0 END) AS unknown_route
       FROM usage_ledger l LEFT JOIN requests r ON r.id = l.request_id
       WHERE l.kind = 'inference' AND l.payout_microcents > 0
         AND l.host_user_id IN (${userIds.map(() => "?").join(", ")})
         AND (? IS NULL OR l.created_at >= ?) AND (? IS NULL OR l.created_at < ?)
       GROUP BY l.host_user_id ORDER BY l.host_user_id`,
      ...userIds, since, since, until, until,
    ).map((r) => ({
      userId: String(r.host_user_id),
      paidAttempts: Number(r.paid_attempts),
      standardPayoutMicrocents: Number(r.standard_payout),
      trustedPayoutMicrocents: Number(r.trusted_payout),
      unknownRoutePaidAttempts: Number(r.unknown_route),
    }));
  }
}
