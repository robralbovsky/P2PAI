// Orchestrator-side bounds on token usage. We do not ship a tokenizer for every model,
// but we can bound what a host is allowed to claim: byte-level BPE tokens decode to >= 1 byte,
// so completion tokens can never exceed the UTF-8 bytes actually delivered.
import type { Usage, WireMessage } from "@p2pai/shared";

export const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Rough estimate (~4 bytes/token) used when the backend reports nothing. */
export const estimateTokens = (s: string) => (s.length === 0 ? 0 : Math.max(1, Math.ceil(utf8Bytes(s) / 4)));

/** Upper bound on prompt tokens: content bytes + chat-template overhead per message. */
export function promptTokenCap(messages: WireMessage[], continuation: string | null): number {
  const bytes = messages.reduce((n, m) => n + utf8Bytes(m.content), 0) + utf8Bytes(continuation ?? "");
  return bytes + messages.length * 16 + 64;
}

export function estimatePromptTokens(messages: WireMessage[], continuation: string | null): number {
  return messages.reduce((n, m) => n + estimateTokens(m.content) + 4, 0) + estimateTokens(continuation ?? "") + 3;
}

export interface CreditedUsage {
  reported: Usage | null;
  credited: Usage;
}

/** Cap host-reported usage by what we can verify. Falls back to estimates when unreported. */
export function creditUsage(args: {
  reported: Usage | null;
  messages: WireMessage[];
  continuation: string | null;
  deliveredText: string;
  chunkCount: number;
}): CreditedUsage {
  const { reported, messages, continuation, deliveredText, chunkCount } = args;
  const completionCap = utf8Bytes(deliveredText);
  const promptCap = promptTokenCap(messages, continuation);
  // Unreported (e.g. host died mid-stream): each streamed chunk carries >= 1 token, so the chunk
  // count is a conservative lower bound — never over-credit a host that failed.
  const completion = reported
    ? Math.min(reported.completionTokens, completionCap)
    : Math.min(chunkCount > 0 ? chunkCount : estimateTokens(deliveredText), completionCap);
  const prompt = reported
    ? Math.min(reported.promptTokens, promptCap)
    : estimatePromptTokens(messages, continuation);
  return { reported, credited: { promptTokens: prompt, completionTokens: completion } };
}
