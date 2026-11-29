// Persistence boundary. Business logic only talks to this interface, so the SQLite
// implementation can be swapped for Supabase Postgres (Phase 2) without other changes.
// All methods are async even though SQLite is sync, to match a network-backed store.
import type { HardwareInfo, ModelInfo, Usage } from "@p2pai/shared";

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
  label: string;
  createdAt: string;
  revoked: boolean;
}

export type RequestStatus = "running" | "completed" | "failed" | "aborted" | "client_closed";

export interface RequestRecord {
  id: string;
  apiKeyId: string | null;
  model: string;
  stream: boolean;
  status: RequestStatus;
  attempts: number;
  promptTokens: number;
  completionTokens: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface LedgerEntryInput {
  requestId: string;
  nodeId: string;
  model: string;
  kind: "inference" | "benchmark";
  /** true if the node failed before finishing (credited for delivered tokens only). */
  partial: boolean;
  reported: Usage | null;
  credited: Usage;
  durationMs: number;
  tps: number | null;
}

export interface LedgerSummaryRow {
  nodeId: string;
  nodeName: string | null;
  jobs: number;
  partialJobs: number;
  promptTokens: number;
  completionTokens: number;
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
  init(): Promise<void>;
  close(): Promise<void>;

  // Nodes
  getNode(id: string): Promise<NodeRecord | null>;
  createNode(n: { id: string; secretHash: string; name: string | null }): Promise<void>;
  rotateNodeSecret(id: string, secretHash: string): Promise<void>;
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

  // Buyer API keys
  findApiKeyByHash(hash: string): Promise<ApiKeyRecord | null>;
  createApiKey(k: { id: string; hash: string; label: string }): Promise<void>;
  apiKeyExists(hash: string): Promise<boolean>;

  // Requests & ledger
  createRequest(r: { id: string; apiKeyId: string | null; model: string; stream: boolean }): Promise<void>;
  finishRequest(id: string, r: { status: RequestStatus; attempts: number; usage: Usage; error: string | null }): Promise<void>;
  abortRunningRequests(): Promise<number>;
  listRequests(limit: number): Promise<RequestRecord[]>;
  addLedgerEntry(e: LedgerEntryInput): Promise<void>;
  listLedgerEntries(requestId: string): Promise<Array<LedgerEntryInput & { createdAt: string }>>;
  ledgerSummary(): Promise<LedgerSummaryRow[]>;
}
