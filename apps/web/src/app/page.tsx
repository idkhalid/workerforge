import Link from "next/link";
import { Card, Badge } from "@/components/ui";

export default function HomePage() {
  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-border pb-6">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <Badge tone="accent">CLOUDFLARE WORKERS TARGET</Badge>
            <Badge tone="success">AI-OPTIONAL ARCHITECTURE</Badge>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            WorkerForge Migration Control Plane
          </h1>
          <p className="text-sm text-slate-400 mt-1 max-w-2xl">
            Import ZIP archives or GitHub repositories, inspect AST compatibility reports, run deterministic rule-based or optional AI-assisted transformations, validate with Wrangler, and export reproducible Workers bundles.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Link
            href="/projects/new"
            className="px-4 py-2 text-sm font-semibold rounded-md bg-accent text-slate-950 hover:bg-accentMuted transition-colors"
          >
            + New Migration
          </Link>
          <Link
            href="/projects"
            className="px-4 py-2 text-sm rounded-md bg-panelAlt border border-border text-slate-200 hover:bg-slate-800 transition-colors"
          >
            View Projects
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="p-5 space-y-2">
          <div className="text-xs font-mono text-slate-400">MODE 01 // DEFAULT</div>
          <h2 className="text-base font-semibold text-white">Deterministic AST Engine</h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            Zero AI API keys or external network calls required. Uses Babel, Tree-sitter PHP, parse5, PostCSS, and SQL dialect analyzers.
          </p>
        </Card>
        <Card className="p-5 space-y-2">
          <div className="text-xs font-mono text-slate-400">MODE 02 // OPTIONAL</div>
          <h2 className="text-base font-semibold text-white">AI-Assisted Semantic Patches</h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            Runs deterministic passes first, then dispatches bounded, secret-redacted semantic tasks validated through the AST patch gate.
          </p>
        </Card>
        <Card className="p-5 space-y-2">
          <div className="text-xs font-mono text-slate-400">STAGE 14-17 // VERIFICATION</div>
          <h2 className="text-base font-semibold text-white">Wrangler Sandbox Validation</h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            Validates generated wrangler.jsonc, static assets, and TypeScript Worker entrypoints via isolated dry-run builds before ZIP export.
          </p>
        </Card>
      </div>
    </div>
  );
}
