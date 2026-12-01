// Works through Batch API jobs in the background: one line at a time per batch, up to
// P2P_BATCH_CONCURRENCY batches at once, on idle hosts only (never ahead of interactive traffic).
// Progress is a cursor stored with each result line, so a restart resumes where it stopped. A line that
// was running when the process died runs again (at-least-once), so it can be billed twice in that case.
import { parseBatchInput, type BatchLine } from "../api/batches";
import type { OpenAiApi } from "../api/openai";
import type { Config } from "../config";
import type { BatchError, BatchRecord, BatchStatus, Store } from "../db/store";
import { log } from "../log";
import { newId } from "../util/ids";

const PURGE_EVERY_MS = 60 * 60 * 1000;

export class BatchRunner {
  private readonly running = new Map<string, Promise<void>>();
  /** Parsed input per batch, so a 10k-line file is read once, not once per line. */
  private readonly inputs = new Map<string, BatchLine[]>();
  private readonly abort = new AbortController();
  private timers: NodeJS.Timeout[] = [];
  private ticking = false;
  private stopped = false;
  private lastTickAt = 0;

  constructor(
    private readonly store: Store,
    private readonly openai: OpenAiApi,
    private readonly cfg: Pick<Config, "batchConcurrency" | "batchMaxRequests" | "batchRetentionMs" | "batchMaxStorageBytes">,
    private readonly tickMs = 2_000,
  ) {}

  start() {
    this.timers.push(setInterval(() => this.kick(), this.tickMs));
    this.timers.push(setInterval(() => void this.purge(), PURGE_EVERY_MS));
    void this.purge();
    this.kick();
  }

  /** Abort in-flight lines (they run again after a restart) and wait for workers to return. */
  async stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.abort.abort();
    await Promise.allSettled([...this.running.values()]);
  }

  /**
   * Look for work now: called by the API after a create or cancel, and on every registry change (a host
   * may have become idle). Throttled, because registry changes can be frequent and each look is a query.
   */
  kick() {
    if (Date.now() - this.lastTickAt < 250) return;
    void this.tick();
  }

  private async tick() {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    this.lastTickAt = Date.now();
    try {
      for (const b of await this.store.listActiveBatches()) {
        if (this.running.has(b.id)) continue;
        // Cancelling and expiring cost nothing, so they never wait for a free worker slot.
        if (b.status === "cancelling") await this.finish(b, "cancelled");
        else if (Date.now() > Date.parse(b.expiresAt)) await this.finish(b, "expired");
        else if (this.running.size < this.cfg.batchConcurrency) {
          const p = this.work(b.id)
            .catch((err) => log.error("batch worker failed", { batchId: b.id, err: err instanceof Error ? err.stack : String(err) }))
            .finally(() => this.running.delete(b.id));
          this.running.set(b.id, p);
        }
      }
    } catch (err) {
      log.warn("batch tick failed", { err: err instanceof Error ? err.message : String(err) });
    } finally {
      this.ticking = false;
    }
  }

  private async work(id: string) {
    while (!this.stopped) {
      const b = await this.store.getBatch(id);
      if (!b || (b.status !== "in_progress" && b.status !== "cancelling")) return void this.inputs.delete(id);
      if (b.status === "cancelling") return this.finish(b, "cancelled");
      if (Date.now() > Date.parse(b.expiresAt)) return this.finish(b, "expired");
      if (b.cursor >= b.total) return this.finish(b, "completed");

      const balance = await this.store.getCreditBalance(b.userId);
      if (!balance || balance.balanceMicrocents <= 0) {
        return this.finish(b, "failed", [{ code: "insufficient_quota", message: "Credit balance is empty; add credits and submit the remaining requests again.", line: b.cursor + 1 }]);
      }
      // Checked per line, so revoking a leaked key or hitting its limit stops its batches too.
      const key = b.apiKeyId ? await this.store.getApiKey(b.apiKeyId) : null;
      if (!key || key.revoked) {
        return this.finish(b, "failed", [{ code: "invalid_api_key", message: "The API key that created this batch was revoked or deleted.", line: b.cursor + 1 }]);
      }
      if (key.spendLimitMicrocents !== null && key.spentMicrocents >= key.spendLimitMicrocents) {
        return this.finish(b, "failed", [{ code: "key_spend_limit_reached", message: "The API key reached its spend limit; raise it and submit the remaining requests again.", line: b.cursor + 1 }]);
      }
      // Results are stored too: stop before the account's files outgrow the storage cap.
      if ((await this.store.batchStorageBytes(b.userId)) >= this.cfg.batchMaxStorageBytes) {
        return this.finish(b, "failed", [
          { code: "storage_limit_exceeded", message: "Batch file storage for this account is full; delete old files and submit the remaining requests again.", line: b.cursor + 1 },
        ]);
      }
      const lines = await this.input(b);
      const line = lines?.[b.cursor];
      if (!line) return this.finish(b, "failed", [{ code: "invalid_input", message: "The input file is missing or changed.", line: b.cursor + 1 }]);

      const r = await this.openai.completeBatchLine(
        { id: key.id, userId: b.userId, spendLimitMicrocents: key.spendLimitMicrocents, spentMicrocents: key.spentMicrocents },
        line.body,
        this.abort.signal,
      );
      if (r.kind === "retry_later") return; // no idle host for this model right now; a later tick resumes
      const result = {
        id: `batch_req_${newId("x").slice(2)}`,
        custom_id: line.custom_id,
        response: { status_code: r.statusCode, request_id: r.requestId, body: r.body },
        error: null,
      };
      await this.store.recordBatchLine(id, { cursor: b.cursor + 1, ok: r.statusCode === 200, line: JSON.stringify(result) });
    }
  }

  private async input(b: BatchRecord): Promise<BatchLine[] | null> {
    const cached = this.inputs.get(b.id);
    if (cached) return cached;
    const content = await this.store.getBatchFileContent(b.inputFileId);
    if (content === null) return null;
    try {
      const lines = parseBatchInput(content, this.cfg.batchMaxRequests);
      this.inputs.set(b.id, lines);
      return lines;
    } catch (err) {
      log.warn("batch input no longer parses", { batchId: b.id, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /** Final status. Result files that stayed empty are deleted and reported as null, as OpenAI does. */
  private async finish(b: BatchRecord, status: BatchStatus, errors?: BatchError[]) {
    this.inputs.delete(b.id);
    const outputFileId = b.completed > 0 ? b.outputFileId : null;
    const errorFileId = b.failed > 0 ? b.errorFileId : null;
    const changed = await this.store.setBatchStatus(b.id, status, {
      outputFileId,
      errorFileId,
      ...(errors ? { errors } : {}),
      onlyFrom: ["in_progress", "cancelling"],
    });
    if (!changed) return;
    if (!outputFileId && b.outputFileId) await this.store.deleteBatchFile(b.outputFileId);
    if (!errorFileId && b.errorFileId) await this.store.deleteBatchFile(b.errorFileId);
    log.info("batch finished", { batchId: b.id, status, total: b.total, completed: b.completed, failed: b.failed });
  }

  private async purge() {
    try {
      const n = await this.store.purgeBatchData(new Date(Date.now() - this.cfg.batchRetentionMs).toISOString());
      if (n) log.info("purged old batch data", { rows: n });
    } catch (err) {
      log.warn("batch purge failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }
}
