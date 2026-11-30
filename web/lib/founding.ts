// Founding Host Beta counter as shown on /host. Pure (no Next/server imports) so it is unit-tested from
// orchestrator/test/production.test.ts. The orchestrator serves only { slots, claimed }; nothing here can
// carry who holds a slot or what they earned.
import { z } from "zod";

const Body = z.object({
  slots: z.number().int().positive().max(1000),
  claimed: z.number().int().nonnegative(),
});

export interface FoundingSlots {
  slots: number;
  claimed: number;
}

/** Validates the orchestrator's /network/founding-hosts body; null for anything else. Extra fields are dropped. */
export function parseFoundingSlots(body: unknown): FoundingSlots | null {
  const p = Body.safeParse(body);
  if (!p.success) return null;
  return { slots: p.data.slots, claimed: Math.min(p.data.claimed, p.data.slots) };
}
