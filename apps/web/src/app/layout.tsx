import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "WorkerForge — Web-to-Cloudflare Workers Migration Platform",
  description:
    "Deterministic-first AST migration engine with optional AI semantic transformation for Cloudflare Workers."
};

export default function RootLayout({
  children
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen flex flex-col bg-canvas text-slate-100 antialiased">
        <header className="border-b border-border bg-panel/90 backdrop-blur sticky top-0 z-30">
          <div className="max-w-7xl mx-auto px-6 h-14 flex items-center justify-between">
            <div className="flex items-center gap-6">
              <Link href="/" className="flex items-center gap-2.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-accent inline-block" />
                <span className="font-mono font-bold tracking-tight text-sm text-white">
                  WORKERFORGE
                </span>
                <span className="text-[11px] font-mono text-slate-400 border border-border px-1.5 py-0.5 rounded">
                  v0.2.0
                </span>
              </Link>
              <nav className="flex items-center gap-1 text-sm">
                <Link
                  href="/"
                  className="px-3 py-1.5 rounded text-slate-300 hover:text-white hover:bg-panelAlt transition-colors"
                >
                  Dashboard
                </Link>
                <Link
                  href="/projects"
                  className="px-3 py-1.5 rounded text-slate-300 hover:text-white hover:bg-panelAlt transition-colors"
                >
                  Projects
                </Link>
                <Link
                  href="/projects/new"
                  className="px-3 py-1.5 rounded text-slate-300 hover:text-white hover:bg-panelAlt transition-colors"
                >
                  New Migration
                </Link>
                <Link
                  href="/settings"
                  className="px-3 py-1.5 rounded text-slate-300 hover:text-white hover:bg-panelAlt transition-colors"
                >
                  Settings (Optional AI)
                </Link>
              </nav>
            </div>
            <div className="flex items-center gap-2 text-xs font-mono text-slate-400">
              <span className="px-2 py-0.5 rounded bg-emerald-950/70 border border-emerald-800/60 text-emerald-300">
                DETERMINISTIC ENGINE: READY
              </span>
            </div>
          </div>
        </header>
        <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-8">{children}</main>
      </body>
    </html>
  );
}
