import type { Metadata } from "next";
import Link from "next/link";
import { currentUser } from "@/lib/supabase/server";
import { signOut } from "./auth/actions";
import "./globals.css";

export const metadata: Metadata = {
  title: "VRAMGrid — peer-to-peer AI inference on community GPUs",
  description: "OpenAI-compatible LLM inference served by verified community GPUs and Apple Silicon Macs. Prepaid credits for developers, revenue share for GPU hosts.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await currentUser();
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen">
        <header className="sticky top-0 z-10 border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-6xl items-center gap-8 px-6">
            <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_12px] shadow-emerald-400/60" />
              VRAMGrid
            </Link>
            <nav className="flex gap-6 text-sm text-zinc-400">
              <Link href="/host" className="hover:text-zinc-100">
                Host
              </Link>
              <Link href="/buyer" className="hover:text-zinc-100">
                API
              </Link>
            </nav>
            <div className="ml-auto flex items-center gap-3 text-sm">
              {user ? (
                <>
                  <span className="hidden text-zinc-500 sm:inline">{user.email}</span>
                  <form action={signOut}>
                    <button className="rounded-md border border-zinc-800 px-3 py-1.5 text-zinc-300 hover:bg-zinc-900">Sign out</button>
                  </form>
                </>
              ) : (
                <Link href="/login" className="rounded-md bg-emerald-500 px-3 py-1.5 font-medium text-zinc-950 hover:bg-emerald-400">
                  Sign in
                </Link>
              )}
            </div>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-6 py-10">{children}</main>
      </body>
    </html>
  );
}
