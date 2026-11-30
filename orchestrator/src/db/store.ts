// Persistence boundary. Business logic only talks to this interface.
//   SqliteStore   — local dev + tests (zero deps, zero network)
//   PostgresStore — Supabase Postgres, selected automatically when DATABASE_URL is set
// Both must pass the same contract tests (test/store-contract.ts).
import type { CreditBalance, HardwareInfo, ModelInfo, Usage } from "@p2pai/shared";

export type { CreditBalance } from "@p2pai/shared";

export type NodeEventType =
  | "enrolled"
  | "connected"
  | "disconnected"
  | "replaced"
  | "job_failed"
  | "cooldown"
  | "quarantined"
  | "unquarantined"
  | "bench_passed"
  | "bench_failed"
  | "auth_failed";

export interface NodeRecord {
  id: string;
  /** Owner (Supabase auth user id). null only for legacy pre-Phase-2 nodes. */
  userId: string | null;
  secretHash: string;
  name: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  online: boolean;
  agentVersion: string | null;
  hardware: HardwareInfo | null;
  models: ModelInfo[];
  verified: boolean;
  verifiedAt: string | null;
  quarantined: boolean;
  quarantineReason: string | null;
  /** Best observed server-side tok/s per model id. */
  tps: Record<string, number>;
}

export interface ApiKeyRecord {
  id: string;
  userId: string;
  label: string;
  prefix: string;
  createdAt: string;
  revoked: boolean;
}

export interface JoinTokenRecord {
  id: string;
  userId: string;
  label: string;
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
}

export type RequestStatus = "running" | "completed" | "failed" | "aborted" | "client_closed";

export interface RequestRecord {
  id: string;
  apiKeyId: string | null;
  userId: string | null;
  model: string;
  stream: boolean;
  status: RequestStatus;
  attempts: number;
  promptTokens: number;
  completionTokens: number;
  costMicrocents: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** completed = node finished; failed = node errored/died/timed out; cancelled = buyer disconnected. */
export type UsageStatus = "completed" | "failed" | "cancelled";

export interface UsageEntryInput {
  requestId: string;
  kind: "inference" | "benchmark";
  status: UsageStatus;
  model: string;
  /** null when the request failed before any node was assigned. */
  nodeId: string | null;
  hostUserId: string | null;
  apiKeyId: string | null;
  buyerUserId: string | null;
  /** true if the node failed after delivering tokens (credited for delivered tokens only). */
  partial: boolean;
  reported: Usage | null;
  credited: Usage;
  costMicrocents: number;
  payoutMicrocents: number;
  durationMs: number;
  tps: number | null;
  error: string | null;
}

export type UsageEntry = UsageEntryInput & { createdAt: string };

export interface LedgerSummaryRow {
  nodeId: string;
  nodeName: string | null;
  hostUserId: string | null;
  jobs: number;
  partialJobs: number;
  promptTokens: number;
  completionTokens: number;
  payoutMicrocents: number;
  benchmarkJobs: number;
  lastEntryAt: string | null;
}

export interface BenchmarkInput {
  nodeId: string;
  model: string;
  passed: boolean;
  reason: string | null;
  tps: number | null;
  ttftMs: number | null;
  ceilingTps: number | null;
}

export interface Store {
  readonly kind: "sqlite" | "postgres";
  init(): Promise<void>;
  close(): Promise<void>;
  /** Cheap liveness probe (`select 1`) for /health. Rejects if the database is unreachable. */
  ping(): Promise<void>;

  // Nodes
  getNode(id: string): Promise<NodeRecord | null>;
  createNode(n: { id: string; userId: string | null; secretHash: string; name: string | null }): Promise<void>;
  recordNodeConnect(id: string, n: { name: string | null; agentVersion: string; hardware: HardwareInfo; models: ModelInfo[] }): Promise<void>;
  updateNodeModels(id: string, models: ModelInfo[]): Promise<void>;
  touchNode(id: string): Promise<void>;
  setNodeOnline(id: string, online: boolean): Promise<void>;
  setNodeVerified(id: string, verified: boolean): Promise<void>;
  setNodeQuarantine(id: string, quarantined: boolean, reason: string | null): Promise<void>;
  setNodeTps(id: string, model: string, tps: number): Promise<void>;
  listNodes(): Promise<NodeRecord[]>;
  markAllNodesOffline(): Promise<number>;
  addNodeEvent(nodeId: string, type: NodeEventType, detail?: Record<string, unknown>): Promise<void>;
  listNodeEvents(nodeId: string, limit: number): Promise<Array<{ type: string; detail: unknown; createdAt: string }>>;
  addBenchmark(b: BenchmarkInput): Promise<void>;

  // Host join tokens (user-scoped; created from the Host Dashboard)
  createJoinToken(t: { id: string; userId: string; hash: string; prefix: string; label: string; expiresAt: string | null }): Promise<void>;
  /** Active = not revoked and not expired. */
  findActiveJoinTokenByHash(hash: string): Promise<JoinTokenRecord | null>;
  markJoinTokenUsed(id: string): Promise<void>;
  joinTokenExists(hash: string): Promise<boolean>;

  // Buyer API keys (user-scoped; created from the Buyer Dashboard)
  createApiKey(k: { id: string; userId: string; hash: string; prefix: string; label: string }): Promise<void>;
  findApiKeyByHash(hash: string): Promise<ApiKeyRecord | null>;
  touchApiKey(id: string): Promise<void>;
  apiKeyExists(hash: string): Promise<boolean>;

  // Requests & usage ledger
  createRequest(r: { id: string; apiKeyId: string | null; userId: string | null; model: string; stream: boolean }): Promise<void>;
  finishRequest(id: string, r: { status: RequestStatus; attempts: number; usage: Usage; costMicrocents: number; error: string | null }): Promise<void>;
  abortRunningRequests(): Promise<number>;
  listRequests(limit: number): Promise<RequestRecord[]>;
  addUsageEntry(e: UsageEntryInput): Promise<void>;
  listUsageEntries(requestId: string): Promise<UsageEntry[]>;
  ledgerSummary(): Promise<LedgerSummaryRow[]>;

  // Buyer credit (credit_balances). Balances only go up outside the orchestrator: Stripe webhook and
  // the signup starter grant (Postgres), or the dev seed (SQLite).
  /** null = the user has no balance row, which is treated as $0. */
  getCreditBalance(userId: string): Promise<CreditBalance | null>;
  /**
   * Atomically subtract `microcents` (> 0), spending starter credit first. The balance may go below
   * zero. Returns the balance as it was just before this debit (so the caller can tell what paid for
   * it, see splitDebit), or null if the user has no balance row (nothing is debited).
   */
  debitCredits(userId: string, microcents: number): Promise<CreditBalance | null>;
}
