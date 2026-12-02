// Turns a host's streamed tool-call deltas into OpenAI tool calls. The orchestrator mints every call id, checks
// the host's indexes are in order, and enforces parallel_tool_calls: false by dropping any call after the first
// (Ollama has no such switch). Only what this returns as `send` reaches the buyer, and only that is credited.
import type { ToolCallDelta } from "@p2pai/shared";
import { newId } from "../util/ids";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** One `choices[0].delta.tool_calls[]` entry of an OpenAI stream chunk. The first one of each call has id, type and name. */
export interface OpenAiToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function: { name?: string; arguments: string };
}

/** A finished call in a non-streaming `message.tool_calls`. */
export const toOpenAiToolCall = (c: ToolCall) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } });

export class ToolCallAssembler {
  /** Calls delivered to the buyer, by index. */
  readonly calls: ToolCall[] = [];
  /** Calls the host has started, delivered or dropped. */
  private started = 0;

  constructor(private readonly parallel: boolean) {}

  /**
   * Apply one host delta. `send` is the delta for the buyer (null: nothing to send, or a dropped extra call);
   * `error` means the host broke the protocol and the attempt must fail.
   */
  add(d: ToolCallDelta): { send: OpenAiToolCallDelta | null } | { error: string } {
    const args = d.arguments ?? "";
    if (d.index > this.started) return { error: `tool call ${d.index} arrived before tool call ${this.started}` };
    if (d.index === this.started) {
      if (!d.name) return { error: `tool call ${d.index} started without a function name` };
      this.started++;
      if (!this.parallel && d.index > 0) return { send: null };
      const call: ToolCall = { id: newId("call", 12), name: d.name, arguments: args };
      this.calls.push(call);
      return { send: { index: d.index, id: call.id, type: "function", function: { name: call.name, arguments: args } } };
    }
    if (!this.parallel && d.index > 0) return { send: null };
    const call = this.calls[d.index]!;
    if (d.name !== undefined && d.name !== call.name) return { error: `tool call ${d.index} changed its function name` };
    if (!args) return { send: null };
    call.arguments += args;
    return { send: { index: d.index, function: { arguments: args } } };
  }
}
