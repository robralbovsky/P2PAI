// OpenAI-compatible Batch API: POST/GET/DELETE /v1/files, GET /v1/files/:id/content, POST/GET /v1/batches,
// GET /v1/batches/:id, POST /v1/batches/:id/cancel. Requests run at BATCH_PRICE_MULTIPLIER on idle hosts only
// (inference/batch-runner.ts), which is how otherwise idle hours turn into revenue.
// Differences from OpenAI, all on paths clients handle: input lines are validated when the batch is created
// (a bad file is a 400 then, instead of a batch that later fails), and `after` pagination is not supported.
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { Config } from "../config";
import type { BatchFileRecord, BatchRecord, Store } from "../db/store";
import { log } from "../log";
import { newId } from "../util/ids";
import { HttpError, sendJson } from "./http-util";
import type { OpenAiApi } from "./openai";

export const BATCH_ENDPOINT = "/v1/chat/completions";
export const BATCH_WINDOW = "24h";
const WINDOW_MS = 24 * 60 * 60 * 1000;

/** One parsed input line. */
export interface BatchLine {
  custom_id: string;
  body: Record<string, unknown>;
}

const LineSchema = z.object({
  custom_id: z.string().min(1).max(512),
  method: z.literal("POST"),
  url: z.literal(BATCH_ENDPOINT),
  body: z.record(z.string(), z.unknown()),
});

/** Parse and validate a JSONL input file. Throws HttpError naming the first bad line (1-based). */
export function parseBatchInput(content: string, maxRequests: number): BatchLine[] {
  const lines: BatchLine[] = [];
  const seen = new Set<string>();
  const raw = content.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const text = raw[i]!.trim();
    if (!text) continue;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new HttpError(400, `Input file line ${i + 1} is not valid JSON`, "invalid_request_error", "invalid_batch_input");
    }
    const p = LineSchema.safeParse(json);
    if (!p.success) {
      const issue = p.error.issues[0];
      throw new HttpError(
        400,
        `Input file line ${i + 1}: ${issue ? `${issue.path.join(".") || "line"}: ${issue.message}` : "invalid"} (each line needs custom_id, method "POST", url "${BATCH_ENDPOINT}" and body)`,
        "invalid_request_error",
        "invalid_batch_input",
      );
    }
    if (seen.has(p.data.custom_id)) {
      throw new HttpError(400, `Input file line ${i + 1}: duplicate custom_id '${p.data.custom_id}'`, "invalid_request_error", "invalid_batch_input");
    }
    seen.add(p.data.custom_id);
    lines.push({ custom_id: p.data.custom_id, body: p.data.body });
    if (lines.length > maxRequests) {
      throw new HttpError(400, `Input file has more than ${maxRequests} requests`, "invalid_request_error", "invalid_batch_input");
    }
  }
  if (!lines.length) throw new HttpError(400, "Input file has no requests", "invalid_request_error", "invalid_batch_input");
  return lines;
}

const CreateBatch = z.object({
  input_file_id: z.string().min(1),
  endpoint: z.literal(BATCH_ENDPOINT, { error: `endpoint must be '${BATCH_ENDPOINT}'` }),
  completion_window: z.literal(BATCH_WINDOW, { error: `completion_window must be '${BATCH_WINDOW}'` }),
  metadata: z
    .record(z.string().max(64), z.string().max(512))
    .refine((m) => Object.keys(m).length <= 16, "at most 16 metadata keys")
    .nullable()
    .optional(),
});

const unix = (iso: string | null) => (iso ? Math.floor(Date.parse(iso) / 1000) : null);

export function fileObject(f: BatchFileRecord, retentionMs: number) {
  return {
    id: f.id,
    object: "file",
    bytes: f.bytes,
    created_at: unix(f.createdAt),
    expires_at: unix(new Date(Date.parse(f.createdAt) + retentionMs).toISOString()),
    filename: f.filename,
    purpose: f.purpose,
    status: "processed",
    status_details: null,
  };
}

export function batchObject(b: BatchRecord) {
  return {
    id: b.id,
    object: "batch",
    endpoint: b.endpoint,
    errors: b.errors ? { object: "list", data: b.errors.map((e) => ({ code: e.code, message: e.message, param: null, line: e.line ?? null })) } : null,
    input_file_id: b.inputFileId,
    completion_window: b.completionWindow,
    status: b.status,
    output_file_id: b.outputFileId,
    error_file_id: b.errorFileId,
    created_at: unix(b.createdAt),
    in_progress_at: unix(b.inProgressAt),
    expires_at: unix(b.expiresAt),
    finalizing_at: unix(b.finalizingAt),
    completed_at: unix(b.completedAt),
    failed_at: unix(b.failedAt),
    expired_at: unix(b.expiredAt),
    cancelling_at: unix(b.cancellingAt),
    cancelled_at: unix(b.cancelledAt),
    request_counts: { total: b.total, completed: b.completed, failed: b.failed },
    metadata: b.metadata,
  };
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, `Upload exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const notFound = (what: string) => new HttpError(404, `No such ${what}`, "invalid_request_error", "not_found");

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
/** Per-account cap on stored batch files (P2P_BATCH_MAX_STORAGE_BYTES): keeps the free-tier database inside its size. */
export const storageFull = (cap: number, used: number) =>
  new HttpError(
    400,
    `Batch file storage for this account is full (${mb(used)} of ${mb(cap)}). Delete files you no longer need (DELETE /v1/files/{id}); old files are also removed automatically.`,
    "invalid_request_error",
    "storage_limit_exceeded",
  );

export class BatchApi {
  constructor(
    private readonly store: Store,
    private readonly openai: OpenAiApi,
    private readonly cfg: Pick<Config, "batchMaxFileBytes" | "batchMaxRequests" | "batchRetentionMs" | "batchMaxStorageBytes">,
    /** Called after a batch is created so the runner starts without waiting for its next tick. */
    private readonly onCreated: () => void = () => {},
  ) {}

  /** Returns true if the request was handled. `draining`: refuse new uploads and batches during shutdown. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, draining: boolean): Promise<boolean> {
    const parts = url.pathname.split("/").filter(Boolean); // ["v1", "files" | "batches", id?, action?]
    if (parts[0] !== "v1" || (parts[1] !== "files" && parts[1] !== "batches") || parts.length > 4) return false;
    const method = req.method ?? "GET";
    const key = await this.openai.authenticate(req);
    // Uploads and batch creation write to the database: same per-key budget as chat completions.
    if (method === "POST") this.openai.checkRate(key.id);
    const [, kind, id, action] = parts;
    if (draining && method === "POST" && !action) {
      throw new HttpError(503, "Orchestrator is restarting, retry in a few seconds", "server_error", "service_unavailable", { retryAfterSec: 5 });
    }

    if (kind === "files") {
      if (!id && method === "POST") return this.upload(req, res, key.userId);
      if (id && !action && method === "GET") return sendJson(res, 200, fileObject(await this.ownFile(id, key.userId), this.cfg.batchRetentionMs)), true;
      if (id && action === "content" && method === "GET") {
        await this.ownFile(id, key.userId);
        const content = (await this.store.getBatchFileContent(id)) ?? "";
        res.writeHead(200, { "Content-Type": "application/jsonl; charset=utf-8", "Content-Length": Buffer.byteLength(content) });
        res.end(content);
        return true;
      }
      if (id && !action && method === "DELETE") {
        await this.ownFile(id, key.userId);
        await this.store.deleteBatchFile(id);
        return sendJson(res, 200, { id, object: "file", deleted: true }), true;
      }
    } else {
      if (!id && method === "POST") return this.create(req, res, key.id, key.userId);
      if (!id && method === "GET") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1), 100);
        const rows = await this.store.listBatches(key.userId, limit + 1);
        const data = rows.slice(0, limit).map(batchObject);
        return sendJson(res, 200, { object: "list", data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: rows.length > limit }), true;
      }
      if (id && !action && method === "GET") return sendJson(res, 200, batchObject(await this.ownBatch(id, key.userId))), true;
      if (id && action === "cancel" && method === "POST") {
        await this.ownBatch(id, key.userId);
        await this.store.setBatchStatus(id, "cancelling", { onlyFrom: ["in_progress", "validating"] });
        this.onCreated();
        return sendJson(res, 200, batchObject((await this.store.getBatch(id))!)), true;
      }
    }
    throw new HttpError(404, `Unknown route ${method} ${url.pathname}`, "invalid_request_error", "not_found");
  }

  private async ownFile(id: string, userId: string) {
    const f = await this.store.getBatchFile(id);
    if (!f || f.userId !== userId) throw notFound("file"); // someone else's file looks exactly like a missing one
    return f;
  }

  private async ownBatch(id: string, userId: string) {
    const b = await this.store.getBatch(id);
    if (!b || b.userId !== userId) throw notFound("batch");
    return b;
  }

  private async upload(req: IncomingMessage, res: ServerResponse, userId: string) {
    const type = req.headers["content-type"] ?? "";
    if (!/^multipart\/form-data/i.test(type)) throw new HttpError(400, "Upload with multipart/form-data (fields: purpose, file)");
    // Checked before reading the body, so a full account costs us nothing to refuse; again once the size is known.
    const used = await this.store.batchStorageBytes(userId);
    if (used >= this.cfg.batchMaxStorageBytes) throw storageFull(this.cfg.batchMaxStorageBytes, used);
    const raw = await readBody(req, this.cfg.batchMaxFileBytes + 64 * 1024); // + multipart framing
    let form: FormData;
    try {
      form = await new Response(new Uint8Array(raw), { headers: { "content-type": type } }).formData();
    } catch {
      throw new HttpError(400, "Could not parse the multipart upload");
    }
    const purpose = form.get("purpose");
    const file = form.get("file");
    if (purpose !== "batch") throw new HttpError(400, "Only purpose 'batch' is supported", "invalid_request_error", "unsupported_feature");
    if (!file || typeof file === "string") throw new HttpError(400, "Missing 'file' part");
    if (file.size > this.cfg.batchMaxFileBytes) throw new HttpError(413, `File exceeds ${this.cfg.batchMaxFileBytes} bytes`);
    if (used + file.size > this.cfg.batchMaxStorageBytes) throw storageFull(this.cfg.batchMaxStorageBytes, used);
    const content = await file.text();
    const id = `file-${newId("x").slice(2)}`;
    await this.store.createBatchFile({ id, userId, purpose: "batch", filename: (file.name || "batch.jsonl").slice(0, 255), content });
    log.info("batch file uploaded", { fileId: id, userId, bytes: file.size });
    sendJson(res, 200, fileObject((await this.store.getBatchFile(id))!, this.cfg.batchRetentionMs));
    return true;
  }

  private async create(req: IncomingMessage, res: ServerResponse, apiKeyId: string, userId: string) {
    const raw = await readBody(req, 64 * 1024);
    let json: unknown;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "Request body must be JSON");
    }
    const parsed = CreateBatch.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(400, `Invalid request: ${issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "bad body"}`);
    }
    const input = await this.ownFile(parsed.data.input_file_id, userId);
    if (input.purpose !== "batch") throw new HttpError(400, "input_file_id must be a file uploaded with purpose 'batch'");
    // Results need room too; the runner stops a batch whose results fill the account (batch-runner.ts).
    const used = await this.store.batchStorageBytes(userId);
    if (used >= this.cfg.batchMaxStorageBytes) throw storageFull(this.cfg.batchMaxStorageBytes, used);
    const lines = parseBatchInput((await this.store.getBatchFileContent(input.id)) ?? "", this.cfg.batchMaxRequests);

    const id = `batch_${newId("x").slice(2)}`;
    const outputFileId = `file-${newId("x").slice(2)}`;
    const errorFileId = `file-${newId("x").slice(2)}`;
    await this.store.createBatchFile({ id: outputFileId, userId, purpose: "batch_output", filename: `${id}_output.jsonl`, content: "" });
    await this.store.createBatchFile({ id: errorFileId, userId, purpose: "batch_output", filename: `${id}_error.jsonl`, content: "" });
    await this.store.createBatch({
      id,
      userId,
      apiKeyId,
      inputFileId: input.id,
      outputFileId,
      errorFileId,
      endpoint: BATCH_ENDPOINT,
      completionWindow: BATCH_WINDOW,
      total: lines.length,
      metadata: parsed.data.metadata ?? null,
      expiresAt: new Date(Date.now() + WINDOW_MS).toISOString(),
    });
    log.info("batch created", { batchId: id, userId, requests: lines.length });
    this.onCreated();
    sendJson(res, 200, batchObject((await this.store.getBatch(id))!));
    return true;
  }
}
