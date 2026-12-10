// Next.js 16 proxy (formerly middleware): refresh the Supabase session cookie on every request, keep signed-out users
// out of the buyer dashboard, and carry ?ref= referral codes to the account (lib/referral.ts). /host is public:
// signed-out visitors get the setup guide and security FAQ; the page itself only queries host data for a signed-in user.
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { SUPABASE_CONFIGURED, SUPABASE_KEY, SUPABASE_URL } from "./lib/env";
import { REF_COOKIE, REF_COOKIE_MAX_AGE_S, REF_PARAM, isOwnReferralCode, parseReferralCode } from "./lib/referral";

type Supabase = ReturnType<typeof createServerClient>;

export async function proxy(request: NextRequest) {
  // A ?ref= link on any page is remembered (the last one clicked wins) until a signed-in request attaches it.
  const linkRef = parseReferralCode(request.nextUrl.searchParams.get(REF_PARAM));
  let response = NextResponse.next({ request });
  if (!SUPABASE_CONFIGURED) return rememberRef(request, response, linkRef);

  const supabase = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const { name, value } of list) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of list) response.cookies.set(name, value, options);
      },
    },
  });
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Only requests that carry a code pay for the extra query: right after signup or sign-in, or on a ?ref= link.
  const pendingRef = linkRef ?? parseReferralCode(request.cookies.get(REF_COOKIE)?.value);
  const attached = user && pendingRef ? await attachReferral(supabase, user.id, pendingRef) : false;

  const path = request.nextUrl.pathname;
  if (!user && path.startsWith("/buyer")) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = `?next=${encodeURIComponent(path)}`;
    response = NextResponse.redirect(url);
  }
  return attached ? forgetRef(request, response) : rememberRef(request, response, linkRef);
}

/**
 * Writes the code to the signed-in user's profile while it has no referrer (RLS: own row only; 009's trigger refuses
 * overwrites). True once the cookie has done its job: attached, already attributed, or refused for good (their own
 * code). False on errors worth retrying on a later request, e.g. 009 not applied yet.
 */
async function attachReferral(supabase: Supabase, userId: string, code: string): Promise<boolean> {
  if (isOwnReferralCode(code, userId)) return true;
  const { error } = await supabase.from("profiles").update({ referred_by: code }).eq("id", userId).is("referred_by", null);
  if (!error) return true;
  if (error.code === "23514") return true; // check_violation: the database will never take this code for this user
  console.warn(`[referral] attach failed user=${userId}: ${error.message}`);
  return false;
}

function rememberRef(request: NextRequest, response: NextResponse, code: string | null) {
  if (code) {
    response.cookies.set(REF_COOKIE, code, {
      httpOnly: true,
      sameSite: "lax",
      secure: request.nextUrl.protocol === "https:",
      path: "/",
      maxAge: REF_COOKIE_MAX_AGE_S,
    });
  }
  return response;
}

function forgetRef(request: NextRequest, response: NextResponse) {
  if (request.cookies.has(REF_COOKIE)) response.cookies.delete(REF_COOKIE);
  return response;
}

export const config = {
  // No session needed (and no Set-Cookie, so the CDN can cache the public /api/grid and /api/founding-slots,
  // and link-preview crawlers get social cards and icons without a Supabase round-trip): skip the proxy. Same for the
  // crawler files (robots.txt, sitemap.xml, llms.txt), so the CDN can cache them.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|robots\\.txt|sitemap\\.xml|llms\\.txt|api/stripe/webhook|api/grid|api/founding-slots|(?:.*/)?(?:opengraph-image|twitter-image|apple-icon)|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
