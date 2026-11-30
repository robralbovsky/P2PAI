// Social card for /host: the Founding Host Beta pitch. Rendered once at build time.
import { FOUNDING_HOST_SLOTS } from "@p2pai/shared/pricing";
import { OG_CONTENT_TYPE, OG_SIZE, ogCard } from "@/lib/og-card";

export const alt = "VRAMGrid Founding Host Beta: 0% platform fees. Earn credits on idle GPUs and Macs.";
export const size = OG_SIZE;
export const contentType = OG_CONTENT_TYPE;

export default function Image() {
  return ogCard({
    eyebrow: "Founding Host Beta",
    tone: "emerald",
    path: "/host",
    title: [{ text: "0% Platform Fees", accent: true }],
    titleSize: 112,
    subtitle: "Earn Credits on Idle GPUs & Macs",
    chips: [`First ${FOUNDING_HOST_SLOTS} hosts keep 100%`, "Ollama · MLX · LM Studio", "Outbound only, no open ports"],
  });
}
