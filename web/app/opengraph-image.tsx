// Social card for / (and every page without its own). Rendered once at build time.
import { OG_CONTENT_TYPE, OG_SIZE, ogCard } from "@/lib/og-card";

export const alt = "VRAMGrid: open-weight LLMs on community GPUs, behind one OpenAI-compatible API";
export const size = OG_SIZE;
export const contentType = OG_CONTENT_TYPE;

export default function Image() {
  return ogCard({
    eyebrow: "Peer-to-peer AI inference",
    tone: "emerald",
    title: [{ text: "Community GPUs." }, { text: "One OpenAI-compatible API.", accent: true }],
    titleSize: 76,
    subtitle: "Open-weight LLMs on verified home GPUs and Apple Silicon Macs.",
    chips: ["/v1/chat/completions", "SSE streaming + failover", "Prepaid credits, no monthly fees"],
  });
}
