"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Card, Button, Badge } from "@/components/ui";
import { workerForgeApi } from "@/lib/api-client";

export default function NewMigrationPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [importTab, setImportTab] = useState<"zip" | "github">("zip");
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError("Project name is required.");
      return;
    }
    if (importTab === "zip" && !zipFile) {
      setError("Please select a project .zip archive to upload.");
      return;
    }
    if (importTab === "github" && !repoUrl.trim()) {
      setError("Please provide an HTTPS GitHub repository URL.");
      return;
    }

    setSubmitting(true);
    try {
      setStatusText("Creating isolated project workspace...");
      const { project } = await workerForgeApi.createProject({
        name: name.trim(),
        description: description.trim()
      });

      if (importTab === "zip" && zipFile) {
        setStatusText("Validating ZIP archive, checking traversal/bomb guards & scanning files...");
        await workerForgeApi.uploadProjectZip(project.id, zipFile);
      } else {
        setStatusText("Downloading GitHub archive & running safe project scanner...");
        await workerForgeApi.importProjectGithub(
          project.id,
          repoUrl.trim(),
          branch.trim() || undefined
        );
      }

      setStatusText("Dispatching AST compatibility analysis...");
      await workerForgeApi.triggerAnalysis(project.id);

      router.push(`/projects/${project.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
      setSubmitting(false);
      setStatusText(null);
    }
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div className="border-b border-border pb-4">
        <div className="flex items-center gap-2 mb-1.5">
          <Badge tone="success">NO AI KEY REQUIRED</Badge>
          <Badge tone="neutral">SAFE SANDBOX EXTRACTION</Badge>
        </div>
        <h1 className="text-xl font-semibold text-white">New Migration Project</h1>
        <p className="text-xs text-slate-400 mt-1">
          Import an existing web codebase via ZIP upload or HTTPS GitHub repository to run AST detection and Cloudflare Workers compatibility analysis.
        </p>
      </div>

      {error && (
        <Card className="p-3 border-red-800 bg-red-950/40 text-red-200 text-xs font-mono">
          {error}
        </Card>
      )}

      <Card className="p-6">
        <form onSubmit={handleSubmit} className="space-y-5">
          <div className="space-y-1.5">
            <label className="block text-xs font-mono text-slate-300">
              PROJECT NAME *
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Storefront PHP Catalog"
              className="w-full px-3 py-2 text-sm rounded bg-canvas border border-border text-white focus:border-accent focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-mono text-slate-300">
              DESCRIPTION (OPTIONAL)
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Notes on target environment or routes"
              className="w-full px-3 py-2 text-sm rounded bg-canvas border border-border text-white focus:border-accent focus:outline-none"
            />
          </div>

          <div className="space-y-3">
            <div className="flex border-b border-border gap-2">
              <button
                type="button"
                onClick={() => setImportTab("zip")}
                className={`px-4 py-2 text-xs font-mono border-b-2 transition-colors ${
                  importTab === "zip"
                    ? "border-accent text-accent"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                ZIP ARCHIVE UPLOAD
              </button>
              <button
                type="button"
                onClick={() => setImportTab("github")}
                className={`px-4 py-2 text-xs font-mono border-b-2 transition-colors ${
                  importTab === "github"
                    ? "border-accent text-accent"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                GITHUB REPOSITORY
              </button>
            </div>

            {importTab === "zip" ? (
              <div className="p-5 border border-dashed border-border rounded-md bg-canvas/60 space-y-2">
                <label className="block text-xs font-mono text-slate-300">
                  SOURCE ARCHIVE (.ZIP)
                </label>
                <input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(e) => setZipFile(e.target.files?.[0] ?? null)}
                  className="block w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-xs file:font-mono file:bg-panelAlt file:text-slate-200 hover:file:bg-slate-800"
                />
                <p className="text-[11px] text-slate-500">
                  Protected by path-traversal sanitization, compression-ratio bomb checks, and automatic node_modules/vendor filtering.
                </p>
              </div>
            ) : (
              <div className="space-y-3 p-4 border border-border rounded-md bg-canvas/60">
                <div className="space-y-1">
                  <label className="block text-xs font-mono text-slate-300">
                    GITHUB HTTPS URL *
                  </label>
                  <input
                    type="url"
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    placeholder="https://github.com/owner/repository"
                    className="w-full px-3 py-2 text-sm font-mono rounded bg-panel border border-border text-white focus:border-accent focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-mono text-slate-300">
                    BRANCH / REF (OPTIONAL)
                  </label>
                  <input
                    type="text"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    placeholder="main"
                    className="w-full px-3 py-2 text-sm font-mono rounded bg-panel border border-border text-white focus:border-accent focus:outline-none"
                  />
                </div>
              </div>
            )}
          </div>

          {statusText && (
            <div className="text-xs font-mono text-accent">{statusText}</div>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <Button type="submit" disabled={submitting}>
              {submitting ? "Importing & Scanning..." : "Import & Analyze Project"}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
