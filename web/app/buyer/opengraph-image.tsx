// Social card for /buyer: the developer API pitch. Rendered once at build time; numbers from @p2pai/shared.
import { BATCH_PRICE_MULTIPLIER, PRICE_TIERS, STARTER_CREDIT_MICROCENTS, formatUsd, perMillionUsd } from "@p2pai/shared/pricing";
import { OG_CONTENT_TYPE, OG_SIZE, ogCard } from "@/lib/og-card";

export const alt = "VRAMGrid API: OpenAI-compatible inference for open-weight LLMs, pay per token.";
export const size = OG_SIZE;
export const contentType = OG_CONTENT_TYPE;

export default function Image() {
  return ogCard({
    eyebrow: "For developers",
    tone: "sky",
    path: "/buyer",
    title: [{ text: "OpenAI-Compatible API" }, { text: "for Open-Weight LLMs", accent: true }],
    titleSize: 76,
    subtitle: "Change your base_url. Pay per token.",
    chips: [
      `From ${perMillionUsd(PRICE_TIERS[0]!.promptMicrocentsPerToken)} / 1M input`,
      `Batch ${Math.round((1 - BATCH_PRICE_MULTIPLIER) * 100)}% off`,
      `${formatUsd(STARTER_CREDIT_MICROCENTS)} free credit`,
    ],
  });
}
