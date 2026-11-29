// Deterministic backend for tests/CI and trying the network without a GPU.
// Output = "Echo: <last user message>", emitted word by word at a fixed rate.
// Supports continuation (resumes after the delivered prefix) so failover is verifiable.
import type { ModelInfo } from "@p2pai/shared";
import type { Backend, GenerateRequest, GenerateResult } from "./types";

export interface MockOptions {
  tps: number;
  /** If the last user message contains this string, crash the process after 5 tokens. */
  crashTrigger: string | null;
}

export class MockBackend implements Backend {
  readonly kind = "mock" as const;
  readonly url = "mock://local";
  constructor(private readonly opts: MockOptions) {}

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: "mock-echo", backend: this.kind, sizeBytes: null, quantization: null, moe: null }];
  }

  async generate(req: GenerateRequest, onDelta: (t: string) => void, signal: AbortSignal): Promise<GenerateResult> {
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const full = `Echo: ${lastUser}`;
    const start = req.continuation && full.startsWith(req.continuation) ? req.continuation.length : 0;
    const tokens = full.slice(start).match(/\s*\S+/g) ?? [];
    const max = req.params.max_tokens ?? Infinity;
    const crash = this.opts.crashTrigger !== null && lastUser.includes(this.opts.crashTrigger);
    const delay = 1000 / this.opts.tps;

    let emitted = 0;
    for (const t of tokens) {
      if (signal.aborted) throw new Error("aborted");
      if (emitted >= max) return { finishReason: "length", usage: this.usage(req, emitted) };
      await new Promise((r) => setTimeout(r, delay));
      onDelta(t);
      emitted++;
      if (crash && emitted === 5) {
        console.error("[mock] crash trigger hit - simulating host crash mid-stream");
        process.exit(42);
      }
    }
    return { finishReason: "stop", usage: this.usage(req, emitted) };
  }

  private usage(req: GenerateRequest, completion: number) {
    const words = req.messages.reduce((n, m) => n + m.content.split(/\s+/).filter(Boolean).length, 0);
    return { promptTokens: words + req.messages.length * 4, completionTokens: completion };
  }
}
