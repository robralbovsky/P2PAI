import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SUPABASE_CONFIGURED, SUPABASE_KEY, SUPABASE_URL } from "../env";

/** Per-request Supabase client bound to the user's session cookies. All queries run under RLS. */
export async function createClient() {
  const store = await cookies();
  return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          for (const { name, value, options } of list) store.set(name, value, options);
        } catch {
          // Called from a Server Component: cookies are read-only there; proxy.ts refreshes them.
        }
      },
    },
  });
}

/** Signed-in user + client, or redirect to /login. */
export async function requireUser(next: string) {
  if (!SUPABASE_CONFIGURED) redirect("/login");
  const supabase = await createClient();
  // getUser() verifies the JWT with Supabase; getSession() would trust the cookie blindly.
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(next)}`);
  return { supabase, user };
}

export async function currentUser() {
  if (!SUPABASE_CONFIGURED) return null;
  const supabase = await createClient();
  return (await supabase.auth.getUser()).data.user;
}
