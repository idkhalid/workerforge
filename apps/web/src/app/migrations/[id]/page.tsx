"use client";

import React, { useEffect, useState, use } from "react";
import Link from "next/link";
import { Card, Badge, Button } from "@/components/ui";
import {
  workerForgeApi,
  type MigrationRecord,
  type MigrationTaskRow,
  type ProjectRecord
} from "@/lib/api-client";
import type { FileDiffEntry } from "@workerforge/shared/types";

const TERMINAL_STATUSES = new Set([
  "completed",
  "completed_with_warnings",
  "failed"
]);

export default function MigrationExecutionPage({
  params
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);

  const [migration, setMigration] = useState<MigrationRecord | null>(null);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [tasks, setTasks] = useState<MigrationTaskRow[]>([]);
  const [diffs, setDiffs] = useState<FileDiffEntry[]>([]);
  const [selectedDiffIdx, setSelectedDiffIdx] = useState(0);
  const [exportArtifact, setExportArtifact] = useState<{
    id: string;
    fileName: string;
    sizeBytes: number;
    sha256: string;
    expiresAt: string;
  } | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<
    "progress" | "diff" | "validation" | "export"
  >("progress");
  const [revalidating, setRevalidating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const data = await workerForgeApi.getMigration(id);
      setMigration(data.migration);
      setProject(data.project);
      setTasks(data.tasks);
      setExportArtifact(data.exportArtifact);

      if (TERMINAL_STATUSES.has(data.migration.status)) {
        const [diffData, dlUrl] = await Promise.all([
          workerForgeApi.getMigrationDiff(id),
          workerForgeApi.getExportDownloadUrl(id)
        ]);
        setDiffs(diffData.diffs);
        setDownloadUrl(dlUrl);
        setRevalidating(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load migration");
    }
  }

  useEffect(() => {
    void refresh();
  }, [id]);

  useEffect(() => {
    if (migration && TERMINAL_STATUSES.has(migration.status) && !revalidating) {
      return;
    }
    const timer = setInterval(() => {
      void refresh();
    }, 1500);
    return () => clearInterval(timer);
  }, [migration?.status, revalidating]);

  async function handleRevalidate() {
    setRevalidating(true);
    try {
      await workerForgeApi.revalidateMigration(id);
      setTimeout(() => {
        void refresh();
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Re-validation failed");
      setRevalidating(false);
    }
  }

  const currentDiff = diffs[selectedDiffIdx] ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-border pb-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-mono text-slate-400 mb-1">
            {project && (
              <>
                <Link href={`/projects/${project.id}`} className="hover:text-white">
                  {project.name}
                </Link>
                <span>/</span>
              </>
            )}
            <span className="text-slate-200">{id}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl font-semibold text-white">
              Migration Run
            </h1>
            {migration && (
              <>
                <Badge tone="accent">{migration.mode.toUpperCase()}</Badge>
                <Badge
                  tone={
                    migration.status === "completed"
                      ? "success"
                      : migration.status === "completed_with_warnings"
                        ? "warning"
                        : migration.status === "failed"
                          ? "danger"
                          : "neutral"
                  }
                >
                  {migration.status.toUpperCase()}
                </Badge>
              </>
            )}
          </div>
        </div>

        {downloadUrl && exportArtifact && (
          <a
            href={downloadUrl}
            className="px-4 py-2 text-xs font-mono font-semibold rounded bg-accent text-slate-950 hover:bg-accentMuted"
          >
            Download {exportArtifact.fileName} (
            {(exportArtifact.sizeBytes / 1024).toFixed(1)} KB)
          </a>
        )}
      </div>

      {error && (
        <Card className="p-3 border-red-800 bg-red-950/40 text-red-200 text-xs font-mono">
          {error}
        </Card>
      )}

      <div className="flex border-b border-border gap-1">
        {(
          [
            { key: "progress", label: `1. PROGRESS & LOGS (${tasks.length})` },
            { key: "diff", label: `2. SOURCE DIFF (${diffs.length})` },
            { key: "validation", label: "3. WRANGLER VALIDATION" },
            { key: "export", label: "4. ZIP EXPORT" }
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

      {activeTab === "progress" ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card className="overflow-hidden">
            <div className="px-4 py-2.5 bg-panelAlt border-b border-border text-xs font-mono text-slate-400">
              PIPELINE TASKS ({tasks.length})
            </div>
            <div className="divide-y divide-border text-xs max-h-[480px] overflow-auto">
              {tasks.map((t) => (
                <div key={t.id} className="p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-100">{t.title}</span>
                    <div className="flex items-center gap-1.5">
                      <Badge tone="neutral">{t.appliedBy}</Badge>
                      <Badge
                        tone={
                          t.status === "completed"
                            ? "success"
                            : t.status === "manual_review"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {t.status}
                      </Badge>
                    </div>
                  </div>
                  <div className="font-mono text-[11px] text-slate-500">
                    {t.sourceFile ? `${t.sourceFile} → ` : ""}
                    {t.targetFile}
                  </div>
                  {t.notes.length > 0 && (
                    <ul className="text-[11px] text-amber-300/90 list-disc list-inside">
                      {t.notes.map((n, idx) => (
                        <li key={idx}>{n}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </Card>

          <Card className="overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 bg-panelAlt border-b border-border text-xs font-mono text-slate-400">
              REDACTED PIPELINE LOGS ({migration?.logs.length ?? 0})
            </div>
            <div className="p-4 bg-[#06080c] font-mono text-xs space-y-1.5 max-h-[480px] overflow-auto flex-1">
              {(migration?.logs ?? []).map((entry, idx) => (
                <div key={idx} className="leading-relaxed">
                  <span className="text-slate-600">
                    [{entry.timestamp.slice(11, 19)}]
                  </span>{" "}
                  <span
                    className={
                      entry.level === "error"
                        ? "text-red-400"
                        : entry.level === "warn"
                          ? "text-amber-400"
                          : "text-emerald-400"
                    }
                  >
                    [{entry.stage}]
                  </span>{" "}
                  <span className="text-slate-200">{entry.message}</span>
                </div>
              ))}
            </div>
          </Card>
        </div>
      ) : activeTab === "diff" ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <Card className="lg:col-span-4 overflow-hidden max-h-[560px] overflow-y-auto divide-y divide-border">
            {diffs.map((d, idx) => (
              <button
                key={d.targetFile}
                type="button"
                onClick={() => setSelectedDiffIdx(idx)}
                className={`w-full text-left px-3.5 py-2.5 text-xs font-mono transition-colors ${
                  idx === selectedDiffIdx
                    ? "bg-panelAlt text-white"
                    : "text-slate-400 hover:bg-panelAlt/40"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate">{d.targetFile}</span>
                  <Badge
                    tone={
                      d.status === "manual_review"
                        ? "warning"
                        : d.appliedBy === "ai"
                          ? "accent"
                          : "success"
                    }
                  >
                    {d.appliedBy}
                  </Badge>
                </div>
                <div className="flex items-center gap-2 text-[11px] mt-1">
                  <span className="text-emerald-400">+{d.additions}</span>
                  <span className="text-red-400">-{d.deletions}</span>
                  {d.status === "manual_review" && (
                    <span className="text-amber-300">• review</span>
                  )}
                </div>
              </button>
            ))}
          </Card>

          <Card className="lg:col-span-8 overflow-hidden">
            {currentDiff ? (
              <div>
                <div className="px-4 py-2.5 bg-panelAlt border-b border-border flex items-center justify-between text-xs font-mono">
                  <span className="text-white">
                    {currentDiff.sourceFile
                      ? `${currentDiff.sourceFile} → ${currentDiff.targetFile}`
                      : currentDiff.targetFile}
                  </span>
                  <Badge tone="neutral">{currentDiff.status}</Badge>
                </div>
                <pre className="p-4 bg-[#06080c] text-xs font-mono overflow-auto max-h-[510px] leading-5">
                  {currentDiff.unifiedDiff.split("\n").map((line, i) => {
                    const color = line.startsWith("+++") || line.startsWith("---")
                      ? "text-slate-400"
                      : line.startsWith("@@")
                        ? "text-cyan-400"
                        : line.startsWith("+")
                          ? "text-emerald-300 bg-emerald-950/30"
                          : line.startsWith("-")
                            ? "text-red-300 bg-red-950/30"
                            : "text-slate-300";
                    return (
                      <div key={i} className={`px-1 ${color}`}>
                        {line}
                      </div>
                    );
                  })}
                </pre>
              </div>
            ) : (
              <div className="p-8 text-center text-xs font-mono text-slate-400">
                No text diffs available yet.
              </div>
            )}
          </Card>
        </div>
      ) : activeTab === "validation" ? (
        <div className="space-y-4">
          {migration?.validationResult ? (
            <>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <Badge
                    tone={
                      migration.validationResult.valid ? "success" : "danger"
                    }
                  >
                    OVERALL:{" "}
                    {migration.validationResult.valid ? "PASSED" : "FAILED"}
                  </Badge>
                  <Badge tone="neutral">
                    SANDBOX: {migration.validationResult.sandboxDriver}
                  </Badge>
                  <span className="text-xs font-mono text-slate-400">
                    Duration: {migration.validationResult.durationMs}ms
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={revalidating}
                  onClick={handleRevalidate}
                >
                  {revalidating
                    ? "Running Wrangler Sandbox..."
                    : "Re-run Wrangler Validation"}
                </Button>
              </div>

              <div className="space-y-3">
                {migration.validationResult.checks.map((chk, idx) => (
                  <Card key={idx} className="p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-semibold text-white">
                        {chk.name}
                      </span>
                      <Badge
                        tone={
                          !chk.passed
                            ? "danger"
                            : chk.severity === "warning"
                              ? "warning"
                              : "success"
                        }
                      >
                        {chk.passed ? chk.severity.toUpperCase() : "FAILED"}
                      </Badge>
                    </div>
                    <p className="text-xs text-slate-300">{chk.message}</p>
                    {chk.output && (
                      <pre className="p-3 rounded bg-[#06080c] border border-border text-[11px] font-mono text-slate-300 overflow-auto max-h-48">
                        {chk.output}
                      </pre>
                    )}
                  </Card>
                ))}
              </div>
            </>
          ) : (
            <Card className="p-8 text-center text-xs font-mono text-slate-400">
              Waiting for Wrangler sandbox validation...
            </Card>
          )}
        </div>
      ) : (
        <Card className="p-6 space-y-5">
          {exportArtifact && downloadUrl ? (
            <>
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-border pb-4">
                <div>
                  <div className="text-xs font-mono text-emerald-400 mb-1">
                    CLOUDFLARE WORKERS ARTIFACT READY
                  </div>
                  <h2 className="text-lg font-mono font-semibold text-white">
                    {exportArtifact.fileName}
                  </h2>
                </div>
                <a
                  href={downloadUrl}
                  className="px-5 py-2.5 text-sm font-semibold rounded-md bg-accent text-slate-950 hover:bg-accentMuted text-center"
                >
                  Download Exported ZIP
                </a>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs font-mono">
                <div className="p-3 rounded bg-canvas border border-border">
                  <div className="text-slate-500">ARCHIVE SIZE</div>
                  <div className="text-white mt-1">
                    {(exportArtifact.sizeBytes / 1024).toFixed(2)} KB
                  </div>
                </div>
                <div className="p-3 rounded bg-canvas border border-border md:col-span-2">
                  <div className="text-slate-500">SHA-256 CHECKSUM</div>
                  <div className="text-white mt-1 break-all">
                    {exportArtifact.sha256}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-mono text-slate-400">
                  DEPLOY WITH WRANGLER CLI
                </div>
                <pre className="p-4 rounded bg-[#06080c] border border-border text-xs font-mono text-slate-200">
                  {[
                    `unzip ${exportArtifact.fileName} -d migrated-worker`,
                    `cd migrated-worker`,
                    `npm install`,
                    `npx wrangler dev`,
                    `npx wrangler deploy`
                  ].join("\n")}
                </pre>
              </div>
            </>
          ) : (
            <div className="text-center text-xs font-mono text-slate-400 py-4">
              Export ZIP archive will appear here once validation completes.
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
