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
  | "auth_failed"
  | "trusted"
  | "untrusted";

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
  /** Vetted by the operator for the premium `<model>:trusted` route. */
  trusted: boolean;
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
  /** Set by the buyer on the dashboard; null = only the account balance limits this key. */
  spendLimitMicrocents: number | null;
  /** Lifetime spend through this key (added by debitCredits). */
  spentMicrocents: number;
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

/**
 * An account holding a Founding Host Beta slot. Slots go in the order each account's first machine passed a
 * verification benchmark; machines that are quarantined now (spoofed hardware) do not count.
 */
export interface FoundingHostRecord {
  userId: string;
  /** When the account's first non-quarantined machine first passed a benchmark. */
  claimedAt: string;
}

/**
 * What the ledger paid one host account, split by the share it was paid at: the standard route pays
 * HOST_PAYOUT_SHARE, `<model>:trusted` pays TRUSTED_HOST_SHARE (known from the request's model id).
 * Operator-only: read by orchestrator/scripts/founding-host-payouts.ts, never served over HTTP.
 */
export interface HostPayoutTotals {
  userId: string;
  /** Inference attempts with a payout > 0. */
  paidAttempts: number;
  standardPayoutMicrocents: number;
  trustedPayoutMicrocents: number;
  /** Paid rows whose request row is missing, so the route is unknown; counted as standard (the smaller top-up). */
  unknownRoutePaidAttempts: number;
}

/** Half-open time window [since, until) over ledger rows; null = unbounded. ISO 8601 strings. */
export interface LedgerWindow {
  since: string | null;
  until: string | null;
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

// ── Batch API (OpenAI-compatible /v1/files + /v1/batches) ──

export type BatchFilePurpose = "batch" | "batch_output";

export interface BatchFileRecord {
  id: string;
  userId: string;
  purpose: BatchFilePurpose;
  filename: string;
  bytes: number;
  createdAt: string;
}

export type BatchStatus = "validating" | "in_progress" | "finalizing" | "completed" | "failed" | "expired" | "cancelling" | "cancelled";

/** Which timestamp column a status change stamps. */
export const BATCH_STATUS_AT: Partial<Record<BatchStatus, string>> = {
  in_progress: "in_progress_at",
  finalizing: "finalizing_at",
  completed: "completed_at",
  failed: "failed_at",
  expired: "expired_at",
  cancelling: "cancelling_at",
  cancelled: "cancelled_at",
};

export interface BatchError {
  code: string;
  message: string;
  line?: number | null;
}

export interface BatchRecord {
  id: string;
  userId: string;
  apiKeyId: string | null;
  inputFileId: string;
  outputFileId: string | null;
  errorFileId: string | null;
  endpoint: string;
  completionWindow: string;
  status: BatchStatus;
  total: number;
  completed: number;
  failed: number;
  /** Index of the next input line to run (lines before it have a result in the output or error file). */
  cursor: number;
  metadata: Record<string, string> | null;
  errors: BatchError[] | null;
  createdAt: string;
  expiresAt: string;
  inProgressAt: string | null;
  finalizingAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  expiredAt: string | null;
  cancellingAt: string | null;
  cancelledAt: string | null;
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
  setNodeTrusted(id: string, trusted: boolean): Promise<void>;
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
  getApiKey(id: string): Promise<ApiKeyRecord | null>;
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

  // Founding Host Beta
  /** The first `limit` accounts with a verified machine, oldest claim first (ties: user id). */
  listFoundingHosts(limit: number): Promise<FoundingHostRecord[]>;
  /** Ledger payouts to these host accounts within `window`. Accounts with no paid rows are omitted. */
  hostPayoutTotals(userIds: string[], window: LedgerWindow): Promise<HostPayoutTotals[]>;

  // Buyer credit (credit_balances). Balances only go up outside the orchestrator: Stripe webhook and
  // the signup starter grant (Postgres), or the dev seed (SQLite).
  /** null = the user has no balance row, which is treated as $0. */
  getCreditBalance(userId: string): Promise<CreditBalance | null>;
  /**
   * Atomically subtract `microcents` (> 0), spending starter credit first, and add it to the API key's
   * `spentMicrocents` when `apiKeyId` is given. The balance may go below zero. Returns the balance as it
   * was just before this debit (so the caller can tell what paid for it, see splitDebit), or null if the
   * user has no balance row (nothing is debited).
   */
  debitCredits(userId: string, microcents: number, apiKeyId?: string | null): Promise<CreditBalance | null>;
  /** Test/admin helper: set or clear a key's spend limit (the web app does this under RLS). */
  setApiKeySpendLimit(id: string, limitMicrocents: number | null): Promise<void>;

  // Batch API. Files hold JSONL text (capped by P2P_BATCH_MAX_FILE_BYTES) and are purged after
  // P2P_BATCH_RETENTION_MS to stay inside the free-tier database size.
  createBatchFile(f: { id: string; userId: string; purpose: BatchFilePurpose; filename: string; content: string }): Promise<void>;
  getBatchFile(id: string): Promise<BatchFileRecord | null>;
  getBatchFileContent(id: string): Promise<string | null>;
  deleteBatchFile(id: string): Promise<void>;
  /** Bytes of every batch file (inputs and results) this account has stored now: the storage cap's measure. */
  batchStorageBytes(userId: string): Promise<number>;
  /** Creates the batch in `in_progress`. */
  createBatch(b: {
    id: string;
    userId: string;
    apiKeyId: string | null;
    inputFileId: string;
    outputFileId: string;
    errorFileId: string;
    endpoint: string;
    completionWindow: string;
    total: number;
    metadata: Record<string, string> | null;
    expiresAt: string;
  }): Promise<void>;
  getBatch(id: string): Promise<BatchRecord | null>;
  /** Newest first. */
  listBatches(userId: string, limit: number): Promise<BatchRecord[]>;
  /** Batches the runner still has to work on (`in_progress` or `cancelling`), oldest first. */
  listActiveBatches(): Promise<BatchRecord[]>;
  /**
   * Move a batch to `status` and stamp its `<status>_at` time. With `onlyFrom`, nothing changes unless the
   * batch is currently in one of those statuses; returns whether it changed.
   */
  setBatchStatus(
    id: string,
    status: BatchStatus,
    extra?: { errors?: BatchError[] | null; outputFileId?: string | null; errorFileId?: string | null; onlyFrom?: BatchStatus[] },
  ): Promise<boolean>;
  /** Append one result line to the output (ok) or error file and advance the cursor, in one atomic step. */
  recordBatchLine(id: string, r: { cursor: number; ok: boolean; line: string }): Promise<void>;
  /** Delete finished batches and all batch files created before `beforeIso`. Returns rows deleted. */
  purgeBatchData(beforeIso: string): Promise<number>;
}
