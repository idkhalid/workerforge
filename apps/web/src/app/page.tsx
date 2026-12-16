"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { Card, Badge } from "@/components/ui";
import { workerForgeApi, type ProjectRecord } from "@/lib/api-client";

export default function DashboardPage() {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [health, setHealth] = useState<{
    drivers: { database: string; storage: string; queue: string };
  } | null>(null);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const h = await workerForgeApi.getHealth();
        if (mounted) setHealth(h);
        const [{ projects: list }, ai] = await Promise.all([
          workerForgeApi.listProjects(),
          workerForgeApi.getAISettings()
        ]);
        if (mounted) {
          setProjects(list);
          setAiConfigured(ai.settings.configured);
        }
      } catch (err) {
        if (mounted) {
          setApiError(
            err instanceof Error
              ? err.message
              : "Backend API unreachable at NEXT_PUBLIC_API_URL"
          );
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  return (
    <div className="space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-border pb-6">
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <Badge tone="accent">CLOUDFLARE WORKERS RUNTIME</Badge>
            <Badge tone="success">DETERMINISTIC AST CORE: ACTIVE</Badge>
            <Badge tone={aiConfigured ? "accent" : "neutral"}>
              OPTIONAL AI: {aiConfigured ? "CONFIGURED" : "DISABLED (NON-AI MODE)"}
            </Badge>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            WorkerForge Migration Control Plane
          </h1>
          <p className="text-sm text-slate-400 mt-1 max-w-2xl">
            Import web applications via ZIP or GitHub, inspect AST-level Cloudflare Workers compatibility, execute deterministic or AI-assisted migrations, validate bundles with Wrangler, and export ready-to-deploy projects.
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
            All Projects ({projects.length})
          </Link>
        </div>
      </div>

      {apiError && (
        <Card className="p-4 border-amber-800/70 bg-amber-950/30 text-amber-200 text-xs font-mono">
          API Status Notice: {apiError}. Start the Fastify API server (`pnpm --filter @workerforge/api dev`) on port 4000 to run live migrations.
        </Card>
      )}

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Card className="p-4 space-y-1">
          <div className="text-xs font-mono text-slate-400">TOTAL PROJECTS</div>
          <div className="text-2xl font-mono font-bold text-white">
            {projects.length}
          </div>
          <div className="text-xs text-slate-500">Isolated workspaces</div>
        </Card>
        <Card className="p-4 space-y-1">
          <div className="text-xs font-mono text-slate-400">MIGRATED & VALIDATED</div>
          <div className="text-2xl font-mono font-bold text-emerald-400">
            {projects.filter((p) => p.status === "migrated").length}
          </div>
          <div className="text-xs text-slate-500">Passed Wrangler dry-run</div>
        </Card>
        <Card className="p-4 space-y-1">
          <div className="text-xs font-mono text-slate-400">AST PARSERS</div>
          <div className="text-sm font-mono font-semibold text-slate-200 pt-1">
            Babel • Tree-sitter PHP • parse5 • PostCSS • SQL
          </div>
          <div className="text-xs text-slate-500">Zero AI key required</div>
        </Card>
        <Card className="p-4 space-y-1">
          <div className="text-xs font-mono text-slate-400">INFRA DRIVERS</div>
          <div className="text-xs font-mono text-slate-200 pt-1 space-y-0.5">
            <div>DB: {health?.drivers.database ?? "—"}</div>
            <div>STORAGE: {health?.drivers.storage ?? "—"}</div>
            <div>QUEUE: {health?.drivers.queue ?? "—"}</div>
          </div>
        </Card>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-mono uppercase tracking-wider text-slate-400">
            Recent Projects
          </h2>
          <Link
            href="/projects/new"
            className="text-xs font-mono text-accent hover:underline"
          >
            Import ZIP or GitHub →
          </Link>
        </div>

        {projects.length === 0 ? (
          <Card className="p-8 text-center space-y-3">
            <div className="text-sm text-slate-300 font-medium">
              No projects imported yet
            </div>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Upload a Static HTML, Vanilla JS, PHP Native, Node.js, Express, React, Vue, or Laravel archive to begin deterministic analysis.
            </p>
            <div>
              <Link
                href="/projects/new"
                className="inline-block px-4 py-2 text-xs font-semibold rounded bg-accent text-slate-950 hover:bg-accentMuted"
              >
                Import First Project
              </Link>
            </div>
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <table className="w-full text-left text-sm">
              <thead className="bg-panelAlt border-b border-border text-xs font-mono text-slate-400">
                <tr>
                  <th className="py-2.5 px-4">PROJECT</th>
                  <th className="py-2.5 px-4">FRAMEWORK</th>
                  <th className="py-2.5 px-4">SOURCE</th>
                  <th className="py-2.5 px-4">FILES</th>
                  <th className="py-2.5 px-4">STATUS</th>
                  <th className="py-2.5 px-4 text-right">ACTION</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {projects.slice(0, 8).map((p) => (
                  <tr key={p.id} className="hover:bg-panelAlt/50">
                    <td className="py-3 px-4 font-medium text-white">{p.name}</td>
                    <td className="py-3 px-4">
                      <Badge tone="accent">{p.primaryFramework}</Badge>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-400">
                      {p.sourceType ?? "pending"}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-300">
                      {p.fileCount}
                    </td>
                    <td className="py-3 px-4">
                      <Badge
                        tone={
                          p.status === "migrated"
                            ? "success"
                            : p.status === "failed"
                              ? "danger"
                              : "neutral"
                        }
                      >
                        {p.status}
                      </Badge>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <Link
                        href={`/projects/${p.id}`}
                        className="text-xs font-mono text-accent hover:underline"
                      >
                        Open Workspace →
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </div>
    </div>
  );
}
