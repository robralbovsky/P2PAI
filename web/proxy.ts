// Next.js 16 proxy (formerly middleware): refresh the Supabase session cookie on every request
// and keep signed-out users out of the buyer dashboard. /host is public: signed-out visitors get the
// setup guide and security FAQ; the page itself only queries host data for a signed-in user.
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { SUPABASE_CONFIGURED, SUPABASE_KEY, SUPABASE_URL } from "./lib/env";

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  if (!SUPABASE_CONFIGURED) return response;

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

  const path = request.nextUrl.pathname;
  if (!user && path.startsWith("/buyer")) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = `?next=${encodeURIComponent(path)}`;
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  // No session needed (and no Set-Cookie, so the CDN can cache the public /api/grid and /api/founding-slots,
  // and link-preview crawlers get social cards and icons without a Supabase round-trip): skip the proxy.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/stripe/webhook|api/grid|api/founding-slots|(?:.*/)?(?:opengraph-image|twitter-image|apple-icon)|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
