// Email confirmation landing: supports both PKCE (?code=) and token-hash (?token_hash=&type=) links.
import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { safeNextPath } from "@/lib/safe-next";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const next = safeNextPath(url.searchParams.get("next"));
  const supabase = await createClient();

  const code = url.searchParams.get("code");
  const tokenHash = url.searchParams.get("token_hash");
  const type = url.searchParams.get("type") as EmailOtpType | null;
  const { error } = code
    ? await supabase.auth.exchangeCodeForSession(code)
    : tokenHash && type
      ? await supabase.auth.verifyOtp({ type, token_hash: tokenHash })
      : { error: new Error("missing code") };

  if (error) {
    const dest = url.clone();
    dest.search = "";
    dest.pathname = "/login";
    dest.searchParams.set("error", "Confirmation link is invalid or expired.");
    return NextResponse.redirect(dest);
  }
  // Resolved against our own origin: `next` is a same-site path (with its query, if any).
  return NextResponse.redirect(new URL(next, url.origin));
}
