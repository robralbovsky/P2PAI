// Social preview cards (Open Graph + Twitter summary_large_image) rendered with next/og at build
// time. One layout for every page so link previews look like one product; only copy changes.
// Satori renders a CSS subset: every element with more than one child needs display: flex.
import { ImageResponse } from "next/og";
import { SITE_URL } from "@/lib/env";

export const OG_SIZE = { width: 1200, height: 630 };
export const OG_CONTENT_TYPE = "image/png";

// Tailwind zinc / emerald / sky, so the card matches the site.
export const C = {
  bg: "#09090b",
  line: "#18181b",
  border: "#27272a",
  muted: "#a1a1aa",
  dim: "#71717a",
  text: "#f4f4f5",
  emerald: "#34d399",
  sky: "#38bdf8",
};

/** The "V" mark. Same geometry as app/icon.svg (64×64 viewBox). */
export function VMark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64">
      <rect x="1" y="1" width="62" height="62" rx="14" fill={C.bg} stroke={C.border} strokeWidth="2" />
      <path d="M18 20 L32 45 L46 20" fill="none" stroke={C.emerald} strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

interface OgCardProps {
  eyebrow: string;
  tone: "emerald" | "sky";
  /** One entry per line (Satori does not lay out fragments reliably); accent lines are emerald. */
  title: { text: string; accent?: boolean }[];
  titleSize: number;
  subtitle?: string;
  chips: string[];
  /** Path shown after the domain in the corner, e.g. "/host". */
  path?: string;
}

export function ogCard({ eyebrow, tone, title, titleSize, subtitle, chips, path = "" }: OgCardProps) {
  const accent = C[tone];
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          padding: "64px 80px",
          backgroundColor: C.bg,
          // A glow in the corner over a faint grid: the "grid" in VRAMGrid.
          backgroundImage: `radial-gradient(circle at 88% 8%, ${tone === "emerald" ? "rgba(16,185,129,0.24)" : "rgba(14,165,233,0.22)"}, rgba(9,9,11,0) 55%), linear-gradient(${C.line} 1px, transparent 1px), linear-gradient(90deg, ${C.line} 1px, transparent 1px)`,
          backgroundSize: "100% 100%, 48px 48px, 48px 48px",
          color: C.text,
          fontFamily: "Geist",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
            <VMark size={56} />
            <div style={{ fontSize: 36, letterSpacing: -0.5 }}>VRAMGrid</div>
          </div>
          <div style={{ fontSize: 24, color: C.dim }}>{`${SITE_URL.host}${path}`}</div>
        </div>

        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center" }}>
          <div style={{ display: "flex" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                padding: "8px 18px",
                borderRadius: 999,
                border: `1.5px solid ${accent}`,
                color: accent,
                fontSize: 22,
                letterSpacing: 3,
                textTransform: "uppercase",
              }}
            >
              <div style={{ width: 10, height: 10, borderRadius: 999, backgroundColor: accent }} />
              {eyebrow}
            </div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", marginTop: 30, fontSize: titleSize, letterSpacing: -2, lineHeight: 1.08 }}>
            {title.map((l) => (
              <div key={l.text} style={{ color: l.accent ? C.emerald : C.text }}>
                {l.text}
              </div>
            ))}
          </div>
          {subtitle ? <div style={{ marginTop: 24, fontSize: 32, color: C.muted, lineHeight: 1.3 }}>{subtitle}</div> : null}
        </div>

        <div style={{ display: "flex", gap: 14 }}>
          {chips.map((c) => (
            <div
              key={c}
              style={{
                display: "flex",
                padding: "10px 20px",
                borderRadius: 12,
                border: `1.5px solid ${C.border}`,
                backgroundColor: "rgba(24,24,27,0.85)",
                color: "#d4d4d8",
                fontSize: 22,
              }}
            >
              {c}
            </div>
          ))}
        </div>
      </div>
    ),
    OG_SIZE,
  );
}
