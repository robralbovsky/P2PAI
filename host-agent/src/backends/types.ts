import type { FinishReason, InferParams, ModelInfo, Usage, WireMessage } from "@p2pai/shared";

export interface GenerateRequest {
  model: string;
  messages: WireMessage[];
  params: InferParams;
  /** Assistant prefix already delivered by another host; the backend must continue it. */
  continuation: string | null;
}

export interface GenerateResult {
  finishReason: FinishReason;
  usage: Usage | null;
}

/** Thrown by backends; `retryable=false` means the request itself is invalid. */
export class BackendError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

export interface Backend {
  readonly kind: ModelInfo["backend"];
  readonly url: string;
  listModels(): Promise<ModelInfo[]>;
  generate(req: GenerateRequest, onDelta: (text: string) => void, signal: AbortSignal): Promise<GenerateResult>;
}

/** Messages with the continuation appended as a trailing assistant turn (prefill). */
export function withContinuation(req: GenerateRequest): WireMessage[] {
  return req.continuation ? [...req.messages, { role: "assistant", content: req.continuation }] : req.messages;
}

/** Read a fetch body line by line (NDJSON / SSE). */
export async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line) yield line;
    }
  }
  buf += decoder.decode();
  if (buf.trim()) yield buf.trim();
}

/** Map HTTP status from a local backend to a retryable/non-retryable error. */
export async function httpError(res: Response, what: string): Promise<BackendError> {
  const text = (await res.text().catch(() => "")).slice(0, 500);
  // 400/404/413/422 are the request's fault (bad params, context too long, unknown model is
  // handled as retryable because another host may have it).
  const notRetryable = res.status === 400 || res.status === 413 || res.status === 422;
  return new BackendError(`${what} HTTP ${res.status}: ${text}`, !notRetryable);
}
