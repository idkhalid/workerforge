"use client";

import React, { useEffect, useState, use } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, Badge, Button } from "@/components/ui";
import {
  workerForgeApi,
  type AnalysisRecord,
  type ProjectRecord
} from "@/lib/api-client";
import type {
  CompatibilityClassification,
  MigrationMode,
  MigrationPlan
} from "@workerforge/shared/types";

export default function ProjectWorkspacePage({
  params
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const router = useRouter();

  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisRecord | null>(null);
  const [previewPlan, setPreviewPlan] = useState<MigrationPlan | null>(null);
  const [pastMigrations, setPastMigrations] = useState<
    Array<{
      id: string;
      mode: MigrationMode;
      status: string;
      createdAt: string;
    }>
  >([]);
  const [aiConfigured, setAiConfigured] = useState(false);

  const [activeTab, setActiveTab] = useState<
    "analysis" | "compatibility" | "configure"
  >("analysis");
  const [issueFilter, setIssueFilter] = useState<
    "all" | CompatibilityClassification
  >("all");
  const [selectedMode, setSelectedMode] =
    useState<MigrationMode>("deterministic");
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadWorkspace() {
    try {
      const [{ project: proj }, ai, migs] = await Promise.all([
        workerForgeApi.getProject(id),
        workerForgeApi.getAISettings(),
        workerForgeApi.listProjectMigrations(id)
      ]);
      setProject(proj);
      setAiConfigured(ai.settings.configured);
      setPastMigrations(migs.migrations);

      const anl = await workerForgeApi.getAnalysis(id).catch(() => null);
      if (anl) {
        setAnalysis(anl.analysis);
        setPreviewPlan(anl.previewPlan);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load project");
    }
  }

  useEffect(() => {
    void loadWorkspace();
  }, [id]);

  // Auto-poll if analysis is still queued or running
  useEffect(() => {
    if (
      !analysis ||
      (analysis.status !== "queued" && analysis.status !== "running")
    ) {
      return;
    }
    const timer = setInterval(() => {
      void loadWorkspace();
    }, 1500);
    return () => clearInterval(timer);
  }, [analysis?.status]);

  async function handleRunAnalysis() {
    setError(null);
    try {
      await workerForgeApi.triggerAnalysis(id);
      await loadWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start analysis");
    }
  }

  async function handleStartMigration() {
    setLaunching(true);
    setError(null);
    try {
      const res = await workerForgeApi.startMigration(id, {
        mode: selectedMode,
        ai:
          selectedMode === "ai_assisted"
            ? { enabled: true }
            : { enabled: false }
      });
      router.push(`/migrations/${res.migrationId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start migration");
      setLaunching(false);
    }
  }

  const filteredIssues = (analysis?.issues ?? []).filter((iss) =>
    issueFilter === "all" ? true : iss.classification === issueFilter
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-border pb-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-mono text-slate-400 mb-1">
            <Link href="/projects" className="hover:text-white">
              PROJECTS
            </Link>
            <span>/</span>
            <span className="text-slate-200">{id}</span>
          </div>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold text-white">
              {project?.name ?? "Loading..."}
            </h1>
            {project && <Badge tone="accent">{project.primaryFramework}</Badge>}
            {project && <Badge tone="neutral">{project.status}</Badge>}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={handleRunAnalysis}>
            Re-run AST Analysis
          </Button>
          <Button
            size="sm"
            onClick={() => setActiveTab("configure")}
          >
            Configure Migration →
          </Button>
        </div>
      </div>

      {error && (
        <Card className="p-3 border-red-800 bg-red-950/40 text-red-200 text-xs font-mono">
          {error}
        </Card>
      )}

      <div className="flex border-b border-border gap-1">
        {(
          [
            { key: "analysis", label: "1. PROJECT ANALYSIS" },
            {
              key: "compatibility",
              label: `2. COMPATIBILITY REPORT (${analysis?.issues.length ?? 0})`
            },
            { key: "configure", label: "3. MIGRATION CONFIGURATION" }
          ] as const
        ).map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            className={`px-4 py-2.5 text-xs font-mono border-b-2 transition-colors ${
              activeTab === tab.key
                ? "border-accent text-accent"
                : "border-transparent text-slate-400 hover:text-white"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {!analysis ? (
        <Card className="p-8 text-center space-y-3">
          <div className="text-sm text-slate-300">
            No compatibility analysis available yet.
          </div>
          <Button size="sm" onClick={handleRunAnalysis}>
            Run AST Analysis Now
          </Button>
        </Card>
      ) : analysis.status !== "completed" ? (
        <Card className="p-8 text-center text-xs font-mono text-accent">
          Analysis status: {analysis.status.toUpperCase()}...
        </Card>
      ) : activeTab === "analysis" ? (
        <div className="space-y-6">
          <Card className="p-4 text-xs font-mono text-slate-300 bg-panelAlt/40">
            {analysis.summary}
          </Card>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card className="p-4 space-y-3">
              <div className="text-xs font-mono text-slate-400">
                LANGUAGE DISTRIBUTION
              </div>
              <div className="space-y-1.5 text-xs font-mono">
                {Object.entries(analysis.detectedLanguages)
                  .filter(([, count]) => count > 0)
                  .map(([lang, count]) => (
                    <div key={lang} className="flex justify-between">
                      <span className="text-slate-300 uppercase">{lang}</span>
                      <span className="text-white font-semibold">
                        {count} file(s)
                      </span>
                    </div>
                  ))}
              </div>
            </Card>

            <Card className="p-4 space-y-3">
              <div className="text-xs font-mono text-slate-400">
                DETECTED FRAMEWORKS & ADAPTERS
              </div>
              <div className="space-y-2">
                {analysis.frameworks.map((fw) => (
                  <div
                    key={fw.adapterId}
                    className="p-2 rounded bg-canvas border border-border space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-white">
                        {fw.adapterName}
                      </span>
                      <Badge tone="accent">
                        {fw.priority} • {fw.confidence}
                      </Badge>
                    </div>
                    <ul className="text-[11px] text-slate-400 list-disc list-inside">
                      {fw.evidence.map((ev, idx) => (
                        <li key={idx}>{ev}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </Card>

            <Card className="p-4 space-y-3">
              <div className="text-xs font-mono text-slate-400">
                DETECTED ENTRYPOINTS & ROUTES ({analysis.routes.length})
              </div>
              <div className="space-y-1 text-xs font-mono max-h-48 overflow-auto">
                {analysis.routes.map((r, i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between py-1 border-b border-border/60"
                  >
                    <span className="text-emerald-300">
                      {r.method} {r.path}
                    </span>
                    <span className="text-slate-500">{r.sourceFile}</span>
                  </div>
                ))}
              </div>
            </Card>
          </div>

          {(analysis.databaseMappings.length > 0 ||
            analysis.storageMappings.length > 0) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {analysis.databaseMappings.map((dbm, idx) => (
                <Card key={idx} className="p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono text-slate-400">
                      DATABASE ARCHITECTURE MAPPING
                    </span>
                    <Badge tone="warning">
                      {dbm.sourceEngine.toUpperCase()} →{" "}
                      {dbm.targetService.toUpperCase()}
                    </Badge>
                  </div>
                  <div className="text-xs text-slate-300">
                    Tables:{" "}
                    <span className="font-mono text-white">
                      {dbm.detectedTables.join(", ") || "detected in queries"}
                    </span>
                  </div>
                  <ul className="text-xs text-slate-400 list-disc list-inside space-y-1">
                    {dbm.dialectNotes.map((n, j) => (
                      <li key={j}>{n}</li>
                    ))}
                  </ul>
                </Card>
              ))}

              {analysis.storageMappings.map((stm, idx) => (
                <Card key={idx} className="p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono text-slate-400">
                      STORAGE & STATE MAPPING
                    </span>
                    <Badge tone="warning">
                      {stm.sourceType.toUpperCase()} →{" "}
                      {stm.targetService.toUpperCase()}
                    </Badge>
                  </div>
                  <p className="text-xs text-slate-300">{stm.explanation}</p>
                </Card>
              ))}
            </div>
          )}

          {analysis.dependencies.length > 0 && (
            <Card className="overflow-hidden">
              <div className="px-4 py-2.5 bg-panelAlt border-b border-border text-xs font-mono text-slate-400">
                DEPENDENCY COMPATIBILITY ({analysis.dependencies.length})
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border font-mono text-slate-400">
                  <tr>
                    <th className="py-2 px-4">PACKAGE</th>
                    <th className="py-2 px-4">VERSION</th>
                    <th className="py-2 px-4">ECOSYSTEM</th>
                    <th className="py-2 px-4">WORKERS STATUS</th>
                    <th className="py-2 px-4">NOTES</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {analysis.dependencies.map((dep, i) => (
                    <tr key={i}>
                      <td className="py-2 px-4 font-mono text-white">
                        {dep.name}
                      </td>
                      <td className="py-2 px-4 font-mono text-slate-400">
                        {dep.version}
                      </td>
                      <td className="py-2 px-4 font-mono text-slate-400">
                        {dep.ecosystem}
                      </td>
                      <td className="py-2 px-4">
                        <Badge
                          tone={
                            dep.workersCompatible === "compatible"
                              ? "success"
                              : dep.workersCompatible === "unsupported"
                                ? "danger"
                                : "warning"
                          }
                        >
                          {dep.workersCompatible}
                        </Badge>
                      </td>
                      <td className="py-2 px-4 text-slate-400">
                        {dep.notes ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </div>
      ) : activeTab === "compatibility" ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card className="p-4 border-emerald-800/50">
              <div className="text-xs font-mono text-emerald-400">
                COMPATIBLE FINDINGS
              </div>
              <div className="text-2xl font-mono font-bold text-white mt-1">
                {analysis.issueCounts.compatible}
              </div>
            </Card>
            <Card className="p-4 border-amber-800/50">
              <div className="text-xs font-mono text-amber-400">
                REQUIRES MIGRATION
              </div>
              <div className="text-2xl font-mono font-bold text-white mt-1">
                {analysis.issueCounts.requiresMigration}
              </div>
            </Card>
            <Card className="p-4 border-red-800/50">
              <div className="text-xs font-mono text-red-400">UNSUPPORTED</div>
              <div className="text-2xl font-mono font-bold text-white mt-1">
                {analysis.issueCounts.unsupported}
              </div>
            </Card>
          </div>

          <div className="flex items-center gap-2">
            {(
              [
                { key: "all", label: "All Findings" },
                { key: "compatible", label: "Compatible" },
                { key: "requires_migration", label: "Requires Migration" },
                { key: "unsupported", label: "Unsupported" }
              ] as const
            ).map((f) => (
              <Button
                key={f.key}
                size="sm"
                variant={issueFilter === f.key ? "primary" : "secondary"}
                onClick={() => setIssueFilter(f.key)}
              >
                {f.label}
              </Button>
            ))}
          </div>

          <div className="space-y-2.5">
            {filteredIssues.map((iss) => (
              <Card key={iss.id} className="p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge
                      tone={
                        iss.classification === "compatible"
                          ? "success"
                          : iss.classification === "unsupported"
                            ? "danger"
                            : "warning"
                      }
                    >
                      {iss.classification.toUpperCase()}
                    </Badge>
                    <span className="font-mono text-xs text-accent">
                      {iss.filePath}
                      {iss.line ? `:${iss.line}` : ""}
                    </span>
                    <span className="text-sm font-medium text-white">
                      {iss.detectedFeature}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Badge
                      tone={
                        iss.deterministicMigrationAvailable
                          ? "success"
                          : "neutral"
                      }
                    >
                      DETERMINISTIC:{" "}
                      {iss.deterministicMigrationAvailable ? "YES" : "NO"}
                    </Badge>
                    <Badge
                      tone={iss.aiMigrationAvailable ? "accent" : "neutral"}
                    >
                      OPTIONAL AI: {iss.aiMigrationAvailable ? "YES" : "NO"}
                    </Badge>
                  </div>
                </div>
                <p className="text-xs text-slate-300">{iss.explanation}</p>
                <div className="text-xs text-slate-400 font-mono">
                  Suggested Fix: {iss.suggestedSolution}
                </div>
              </Card>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <button
              type="button"
              onClick={() => setSelectedMode("deterministic")}
              className={`text-left p-5 rounded-lg border transition-all ${
                selectedMode === "deterministic"
                  ? "bg-panelAlt border-accent ring-1 ring-accent"
                  : "bg-panel border-border hover:border-slate-600"
              }`}
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-semibold text-white">
                  Deterministic Mode (Recommended Default)
                </span>
                <Badge tone="success">NO AI API REQUIRED</Badge>
              </div>
              <ul className="text-xs text-slate-400 space-y-1 list-disc list-inside">
                <li>100% AST-based transformations (Babel, Tree-sitter PHP, parse5, PostCSS)</li>
                <li>Zero external AI network calls or API keys needed</li>
                <li>Explicit manual-review stubs & preserved sources for unsupported constructs</li>
              </ul>
            </button>

            <button
              type="button"
              onClick={() => setSelectedMode("ai_assisted")}
              className={`text-left p-5 rounded-lg border transition-all ${
                selectedMode === "ai_assisted"
                  ? "bg-panelAlt border-accent ring-1 ring-accent"
                  : "bg-panel border-border hover:border-slate-600"
              }`}
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-semibold text-white">
                  AI-Assisted Mode (Optional Enhancement)
                </span>
                <Badge tone={aiConfigured ? "accent" : "warning"}>
                  {aiConfigured ? "PROVIDER READY" : "FALLBACK ACTIVE"}
                </Badge>
              </div>
              <ul className="text-xs text-slate-400 space-y-1 list-disc list-inside">
                <li>Executes deterministic AST passes first</li>
                <li>Dispatches secret-redacted semantic tasks (PDO → D1, Sessions → KV/DO)</li>
                <li>Validates patches via Babel AST gate; falls back safely if AI unavailable</li>
              </ul>
            </button>
          </div>

          {selectedMode === "ai_assisted" && !aiConfigured && (
            <Card className="p-3.5 border-amber-800/70 bg-amber-950/30 text-xs text-amber-200 flex items-center justify-between">
              <span>
                No optional AI provider is currently enabled in Settings. Running in AI-Assisted Mode will automatically fall back to deterministic transformation without failing.
              </span>
              <Link
                href="/settings"
                className="font-mono text-accent underline ml-4 whitespace-nowrap"
              >
                Configure AI →
              </Link>
            </Card>
          )}

          {previewPlan && (
            <Card className="p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono text-slate-400">
                  PLANNED MIGRATION TASKS ({previewPlan.tasks.length})
                </span>
                <div className="flex gap-1.5">
                  {previewPlan.bindings.staticAssets && (
                    <Badge tone="neutral">ASSETS</Badge>
                  )}
                  {previewPlan.bindings.nodejsCompat && (
                    <Badge tone="neutral">nodejs_compat</Badge>
                  )}
                  {previewPlan.bindings.d1Databases.length > 0 && (
                    <Badge tone="accent">D1: DB</Badge>
                  )}
                  {previewPlan.bindings.r2Buckets.length > 0 && (
                    <Badge tone="accent">R2: STORAGE</Badge>
                  )}
                </div>
              </div>
              <div className="divide-y divide-border text-xs font-mono max-h-64 overflow-auto">
                {previewPlan.tasks.map((t) => (
                  <div
                    key={t.id}
                    className="py-2 flex items-center justify-between gap-4"
                  >
                    <span className="text-slate-200">{t.title}</span>
                    <div className="flex items-center gap-2">
                      <span className="text-slate-500">{t.targetFile}</span>
                      <Badge tone="neutral">{t.strategy}</Badge>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}

          <div className="flex justify-end">
            <Button size="lg" disabled={launching} onClick={handleStartMigration}>
              {launching
                ? "Launching Migration Pipeline..."
                : `Execute ${
                    selectedMode === "deterministic"
                      ? "Deterministic"
                      : "AI-Assisted"
                  } Migration →`}
            </Button>
          </div>

          {pastMigrations.length > 0 && (
            <Card className="overflow-hidden">
              <div className="px-4 py-2.5 bg-panelAlt border-b border-border text-xs font-mono text-slate-400">
                PREVIOUS MIGRATION RUNS
              </div>
              <div className="divide-y divide-border text-xs font-mono">
                {pastMigrations.map((m) => (
                  <div
                    key={m.id}
                    className="px-4 py-2.5 flex items-center justify-between"
                  >
                    <div className="flex items-center gap-3">
                      <span className="text-white">{m.id}</span>
                      <Badge tone="neutral">{m.mode}</Badge>
                      <Badge
                        tone={
                          m.status === "completed"
                            ? "success"
                            : m.status === "completed_with_warnings"
                              ? "warning"
                              : m.status === "failed"
                                ? "danger"
                                : "neutral"
                        }
                      >
                        {m.status}
                      </Badge>
                    </div>
                    <Link
                      href={`/migrations/${m.id}`}
                      className="text-accent hover:underline"
                    >
                      Inspect Diff, Validation & Export →
                    </Link>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
