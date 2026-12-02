// Orchestrator-side bounds on token usage. We do not ship a tokenizer for every model,
// but we can bound what a host is allowed to claim: byte-level BPE tokens decode to >= 1 byte,
// so completion tokens can never exceed the UTF-8 bytes actually delivered.
import type { Usage, WireMessage, WireTool } from "@p2pai/shared";

export const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");

const bytesToTokens = (bytes: number) => (bytes === 0 ? 0 : Math.max(1, Math.ceil(bytes / 4)));

/** Rough estimate (~4 bytes/token) used when the backend reports nothing. */
export const estimateTokens = (s: string) => bytesToTokens(utf8Bytes(s));

/**
 * Chat templates wrap every tool call in syntax that is generated (or read) as tokens but never reaches the buyer as
 * text, e.g. `<tool_call>{"name": …, "arguments": …}</tool_call>`. Allowed per call on top of its name and arguments.
 */
export const TOOL_CALL_OVERHEAD_TOKENS = 12;
/** The tool-use instructions a template adds when tools are offered, plus framing per tool. */
const TOOLS_TEMPLATE_TOKENS = 256;
const PER_TOOL_TOKENS = 16;

interface CallText {
  name: string;
  arguments: string;
}
const callBytes = (c: CallText) => utf8Bytes(c.name) + utf8Bytes(c.arguments);

/** Bytes of what a host reads for one message: its text, the calls it made, and which call a tool result answers. */
function messageBytes(m: WireMessage): number {
  let n = utf8Bytes(m.content);
  for (const c of m.tool_calls ?? []) n += utf8Bytes(c.id) + callBytes(c.function);
  if (m.tool_call_id) n += utf8Bytes(m.tool_call_id);
  if (m.name) n += utf8Bytes(m.name);
  return n;
}

const toolsBytes = (tools: readonly WireTool[] | undefined) => (tools?.length ? utf8Bytes(JSON.stringify(tools)) : 0);
const historyCalls = (messages: readonly WireMessage[]) => messages.reduce((n, m) => n + (m.tool_calls?.length ?? 0), 0);

/** Upper bound on prompt tokens: content bytes + chat-template overhead per message (and for tools, when offered). */
export function promptTokenCap(messages: WireMessage[], continuation: string | null, tools?: readonly WireTool[]): number {
  const bytes = messages.reduce((n, m) => n + messageBytes(m), 0) + utf8Bytes(continuation ?? "") + toolsBytes(tools);
  const toolOverhead = historyCalls(messages) * TOOL_CALL_OVERHEAD_TOKENS + (tools?.length ? TOOLS_TEMPLATE_TOKENS + tools.length * PER_TOOL_TOKENS : 0);
  return bytes + messages.length * 16 + 64 + toolOverhead;
}

export function estimatePromptTokens(messages: WireMessage[], continuation: string | null, tools?: readonly WireTool[]): number {
  return messages.reduce((n, m) => n + bytesToTokens(messageBytes(m)) + 4, 0) + estimateTokens(continuation ?? "") + bytesToTokens(toolsBytes(tools)) + 3;
}

/** Upper bound on completion tokens for what the buyer received: text bytes, plus each tool call's name, arguments and wrapper. */
export function completionTokenCap(deliveredText: string, toolCalls: readonly CallText[] = []): number {
  return utf8Bytes(deliveredText) + toolCalls.reduce((n, c) => n + callBytes(c) + TOOL_CALL_OVERHEAD_TOKENS, 0);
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
  /** Tools offered to the host (part of its prompt). */
  tools?: readonly WireTool[];
  /** Tool calls this attempt delivered to the buyer. */
  toolCalls?: readonly CallText[];
}): CreditedUsage {
  const { reported, messages, continuation, deliveredText, chunkCount, tools, toolCalls } = args;
  const completionCap = completionTokenCap(deliveredText, toolCalls);
  const promptCap = promptTokenCap(messages, continuation, tools);
  // Unreported (e.g. host died mid-stream): each streamed chunk carries >= 1 token, so the chunk
  // count is a conservative lower bound — never over-credit a host that failed.
  const completion = reported
    ? Math.min(reported.completionTokens, completionCap)
    : Math.min(chunkCount > 0 ? chunkCount : estimateTokens(deliveredText), completionCap);
  const prompt = reported
    ? Math.min(reported.promptTokens, promptCap)
    : estimatePromptTokens(messages, continuation, tools);
  return { reported, credited: { promptTokens: prompt, completionTokens: completion } };
}
