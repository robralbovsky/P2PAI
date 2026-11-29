// SQLite Store using Node's built-in `node:sqlite` (no native deps, $0).
// Schema is Postgres-compatible in spirit (TEXT ids, ISO timestamps, JSON in TEXT)
// so the Phase 2 Supabase migration is mechanical.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ApiKeyRecord,
  BenchmarkInput,
  LedgerEntryInput,
  LedgerSummaryRow,
  NodeEventType,
  NodeRecord,
  RequestRecord,
  RequestStatus,
  Store,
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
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
CREATE INDEX IF NOT EXISTS node_events_node ON node_events(node_id, id);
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
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  api_key_id TEXT,
  model TEXT NOT NULL,
  stream INTEGER NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS requests_created ON requests(created_at);
CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  model TEXT NOT NULL,
  kind TEXT NOT NULL,
  partial INTEGER NOT NULL,
  reported_prompt_tokens INTEGER,
  reported_completion_tokens INTEGER,
  credited_prompt_tokens INTEGER NOT NULL,
  credited_completion_tokens INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  tps REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_node ON ledger_entries(node_id, created_at);
CREATE INDEX IF NOT EXISTS ledger_request ON ledger_entries(request_id);
`;

export class SqliteStore implements Store {
  private db!: DatabaseSync;
  constructor(private readonly file: string) {}

  async init() {
    if (this.file !== ":memory:") mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  async close() {
    this.db.close();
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
      secretHash: String(r.secret_hash),
      name: (r.name as string) ?? null,
      createdAt: String(r.created_at),
      lastSeenAt: (r.last_seen_at as string) ?? null,
      online: r.online === 1,
      agentVersion: (r.agent_version as string) ?? null,
      hardware: parse<HardwareInfo | null>(r.hardware_json, null),
      models: parse<ModelInfo[]>(r.models_json, []),
      verified: r.verified === 1,
      verifiedAt: (r.verified_at as string) ?? null,
      quarantined: r.quarantined === 1,
      quarantineReason: (r.quarantine_reason as string) ?? null,
      tps: parse<Record<string, number>>(r.tps_json, {}),
    };
  }

  // ── Nodes ──
  async getNode(id: string) {
    const r = this.get("SELECT * FROM nodes WHERE id = ?", id);
    return r ? this.toNode(r) : null;
  }
  async createNode(n: { id: string; secretHash: string; name: string | null }) {
    this.run("INSERT INTO nodes (id, secret_hash, name, created_at) VALUES (?, ?, ?, ?)", n.id, n.secretHash, n.name, now());
  }
  async rotateNodeSecret(id: string, secretHash: string) {
    this.run("UPDATE nodes SET secret_hash = ? WHERE id = ?", secretHash, id);
  }
  async recordNodeConnect(id: string, n: { name: string | null; agentVersion: string; hardware: HardwareInfo; models: ModelInfo[] }) {
    // A changed hardware claim invalidates prior verification.
    const prev = await this.getNode(id);
    const hwChanged = prev?.hardware && json(prev.hardware) !== json(n.hardware);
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

  // ── API keys ──
  async findApiKeyByHash(hash: string): Promise<ApiKeyRecord | null> {
    const r = this.get("SELECT id, label, created_at, revoked FROM api_keys WHERE key_hash = ?", hash);
    return r ? { id: String(r.id), label: String(r.label), createdAt: String(r.created_at), revoked: r.revoked === 1 } : null;
  }
  async createApiKey(k: { id: string; hash: string; label: string }) {
    this.run("INSERT INTO api_keys (id, key_hash, label, created_at) VALUES (?, ?, ?, ?)", k.id, k.hash, k.label, now());
  }
  async apiKeyExists(hash: string) {
    return !!this.get("SELECT 1 FROM api_keys WHERE key_hash = ?", hash);
  }

  // ── Requests & ledger ──
  async createRequest(r: { id: string; apiKeyId: string | null; model: string; stream: boolean }) {
    this.run("INSERT INTO requests (id, api_key_id, model, stream, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)", r.id, r.apiKeyId, r.model, r.stream ? 1 : 0, now());
  }
  async finishRequest(id: string, r: { status: RequestStatus; attempts: number; usage: Usage; error: string | null }) {
    this.run(
      "UPDATE requests SET status = ?, attempts = ?, prompt_tokens = ?, completion_tokens = ?, error = ?, finished_at = ? WHERE id = ?",
      r.status, r.attempts, r.usage.promptTokens, r.usage.completionTokens, r.error, now(), id,
    );
  }
  async abortRunningRequests() {
    return Number(this.run("UPDATE requests SET status = 'aborted', error = 'orchestrator restarted', finished_at = ? WHERE status = 'running'", now()).changes);
  }
  async listRequests(limit: number): Promise<RequestRecord[]> {
    return this.all("SELECT * FROM requests ORDER BY created_at DESC LIMIT ?", limit).map((r) => ({
      id: String(r.id),
      apiKeyId: (r.api_key_id as string) ?? null,
      model: String(r.model),
      stream: r.stream === 1,
      status: r.status as RequestStatus,
      attempts: Number(r.attempts),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      error: (r.error as string) ?? null,
      createdAt: String(r.created_at),
      finishedAt: (r.finished_at as string) ?? null,
    }));
  }
  async addLedgerEntry(e: LedgerEntryInput) {
    this.run(
      `INSERT INTO ledger_entries (request_id, node_id, model, kind, partial, reported_prompt_tokens, reported_completion_tokens,
         credited_prompt_tokens, credited_completion_tokens, duration_ms, tps, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      e.requestId, e.nodeId, e.model, e.kind, e.partial ? 1 : 0, e.reported?.promptTokens ?? null, e.reported?.completionTokens ?? null,
      e.credited.promptTokens, e.credited.completionTokens, Math.round(e.durationMs), e.tps, now(),
    );
  }
  async listLedgerEntries(requestId: string) {
    return this.all("SELECT * FROM ledger_entries WHERE request_id = ? ORDER BY id", requestId).map((r) => ({
      requestId: String(r.request_id),
      nodeId: String(r.node_id),
      model: String(r.model),
      kind: r.kind as "inference" | "benchmark",
      partial: r.partial === 1,
      reported: r.reported_completion_tokens == null ? null : { promptTokens: Number(r.reported_prompt_tokens), completionTokens: Number(r.reported_completion_tokens) },
      credited: { promptTokens: Number(r.credited_prompt_tokens), completionTokens: Number(r.credited_completion_tokens) },
      durationMs: Number(r.duration_ms),
      tps: r.tps == null ? null : Number(r.tps),
      createdAt: String(r.created_at),
    }));
  }
  async ledgerSummary(): Promise<LedgerSummaryRow[]> {
    return this.all(
      `SELECT l.node_id, n.name,
         SUM(CASE WHEN l.kind = 'inference' THEN 1 ELSE 0 END) AS jobs,
         SUM(CASE WHEN l.kind = 'inference' AND l.partial = 1 THEN 1 ELSE 0 END) AS partial_jobs,
         SUM(CASE WHEN l.kind = 'inference' THEN l.credited_prompt_tokens ELSE 0 END) AS prompt_tokens,
         SUM(CASE WHEN l.kind = 'inference' THEN l.credited_completion_tokens ELSE 0 END) AS completion_tokens,
         SUM(CASE WHEN l.kind = 'benchmark' THEN 1 ELSE 0 END) AS bench_jobs,
         MAX(l.created_at) AS last_at
       FROM ledger_entries l LEFT JOIN nodes n ON n.id = l.node_id
       GROUP BY l.node_id ORDER BY completion_tokens DESC`,
    ).map((r) => ({
      nodeId: String(r.node_id),
      nodeName: (r.name as string) ?? null,
      jobs: Number(r.jobs),
      partialJobs: Number(r.partial_jobs),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      benchmarkJobs: Number(r.bench_jobs),
      lastEntryAt: (r.last_at as string) ?? null,
    }));
  }
}
