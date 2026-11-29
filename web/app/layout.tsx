import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "p2pAI — peer-to-peer inference",
  description: "OpenAI-compatible LLM inference served by idle Macs.",
};

const nav = [
  { href: "/", label: "Network" },
  { href: "/host", label: "Host earnings" },
  { href: "/buyer", label: "API keys" },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="border-b border-zinc-200 dark:border-zinc-800">
          <div className="mx-auto flex max-w-5xl items-center gap-8 px-6 py-4">
            <Link href="/" className="font-semibold tracking-tight">
              p2pAI
            </Link>
            <nav className="flex gap-6 text-sm text-zinc-600 dark:text-zinc-400">
              {nav.map((n) => (
                <Link key={n.href} href={n.href} className="hover:text-zinc-900 dark:hover:text-zinc-100">
                  {n.label}
                </Link>
              ))}
            </nav>
          </div>
        </header>
        <main className="mx-auto max-w-5xl px-6 py-10">{children}</main>
      </body>
    </html>
  );
}
