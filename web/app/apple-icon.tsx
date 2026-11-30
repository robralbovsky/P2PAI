// 180×180 PNG of the "V" mark for iOS home screens and Safari (which ignores SVG favicons in places).
// Full-bleed background: iOS rounds the corners itself.
import { ImageResponse } from "next/og";
import { C } from "@/lib/og-card";

export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: C.bg }}>
        <svg width="180" height="180" viewBox="0 0 64 64">
          <path d="M18 20 L32 45 L46 20" fill="none" stroke={C.emerald} strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>
    ),
    size,
  );
}
