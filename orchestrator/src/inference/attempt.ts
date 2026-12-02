// Run one job on one node with first-token and stall timeouts. Always resolves (never rejects),
// always cleans up its timers, and cancels the job on the node on every non-success path.
import type { FinishReason, InferFrame, ToolCallDelta, Usage } from "@p2pai/shared";
import type { NodeSession } from "../nodes/session";

export type AttemptOutcome =
  | { kind: "done"; finishReason: FinishReason; usage: Usage | null }
  | { kind: "error"; message: string; retryable: boolean }
  | { kind: "disconnect" }
  | { kind: "timeout"; phase: "first_token" | "stall" }
  | { kind: "aborted" }
  | { kind: "send_failed" };

export interface AttemptResult {
  outcome: AttemptOutcome;
  text: string;
  chunkCount: number;
  startedAt: number;
  firstTokenAt: number | null;
  lastTokenAt: number | null;
  endedAt: number;
}

export function runAttempt(
  node: NodeSession,
  frame: InferFrame,
  opts: {
    firstTokenTimeoutMs: number;
    stallTimeoutMs: number;
    signal: AbortSignal;
    onChunk?: (text: string) => void;
    /**
     * Tool-call deltas, for jobs sent with tools. Returns why the deltas break the protocol (the job is cancelled
     * and the attempt fails as a host error), or null. Without it, any tool call is a protocol error.
     */
    onToolCalls?: (deltas: ToolCallDelta[]) => string | null;
  },
): Promise<AttemptResult> {
  const startedAt = Date.now();
  let text = "";
  let chunkCount = 0;
  let firstTokenAt: number | null = null;
  let lastTokenAt: number | null = null;

  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (outcome: AttemptOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      if (outcome.kind === "timeout" || outcome.kind === "aborted") node.cancelJob(frame.requestId);
      resolve({ outcome, text, chunkCount, startedAt, firstTokenAt, lastTokenAt, endedAt: Date.now() });
    };
    const arm = (ms: number, phase: "first_token" | "stall") => {
      clearTimeout(timer);
      timer = setTimeout(() => finish({ kind: "timeout", phase }), ms);
    };
    const onAbort = () => finish({ kind: "aborted" });

    if (opts.signal.aborted) return finish({ kind: "aborted" });
    opts.signal.addEventListener("abort", onAbort, { once: true });
    arm(opts.firstTokenTimeoutMs, "first_token");

    const ok = node.startJob(frame, {
      onChunk(content, toolCalls) {
        if (settled || (content.length === 0 && !toolCalls?.length)) return;
        const t = Date.now();
        firstTokenAt ??= t;
        lastTokenAt = t;
        chunkCount++;
        text += content;
        arm(opts.stallTimeoutMs, "stall");
        if (content) opts.onChunk?.(content);
        if (toolCalls?.length) {
          const bad = opts.onToolCalls ? opts.onToolCalls(toolCalls) : "tool calls on a job sent without tools";
          if (bad) {
            node.cancelJob(frame.requestId);
            finish({ kind: "error", message: `protocol: ${bad}`, retryable: true });
          }
        }
      },
      onDone: (finishReason, usage) => finish({ kind: "done", finishReason, usage }),
      onError: (message, retryable) => finish({ kind: "error", message, retryable }),
      onDisconnect: () => finish({ kind: "disconnect" }),
    });
    if (!ok) finish({ kind: "send_failed" });
  });
}

/** Server-side decode throughput (excludes time-to-first-token), or null if too few tokens. */
export function measuredTps(r: AttemptResult, completionTokens: number): number | null {
  if (r.firstTokenAt === null || r.lastTokenAt === null || completionTokens < 8) return null;
  const seconds = (r.lastTokenAt - r.firstTokenAt) / 1000;
  return seconds > 0.05 ? (completionTokens - 1) / seconds : null;
}

/**
 * How a failed attempt is described to buyers. Never includes host-supplied text: a host's error message can
 * carry its LAN addresses and local paths, or anything a dishonest host wants buyers to read.
 */
export function publicOutcome(o: AttemptOutcome): string {
  switch (o.kind) {
    case "done":
      return `done (${o.finishReason})`;
    case "error":
      return "host error";
    case "timeout":
      return o.phase === "first_token" ? "timed out waiting for the first token" : "host stopped streaming";
    case "disconnect":
      return "host disconnected";
    case "send_failed":
      return "host unreachable";
    case "aborted":
      return "cancelled";
  }
}

/** Operator-side description (logs, usage_ledger.error, node events): includes the host's own message. */
export function describeOutcome(o: AttemptOutcome): string {
  switch (o.kind) {
    case "done":
      return `done (${o.finishReason})`;
    case "error":
      return `error: ${o.message}`;
    case "timeout":
      return `timeout (${o.phase})`;
    default:
      return o.kind;
  }
}
