"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { Card, Badge, Button } from "@/components/ui";
import { workerForgeApi, type ProjectRecord } from "@/lib/api-client";

export default function ProjectsListPage() {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    try {
      const res = await workerForgeApi.listProjects();
      setProjects(res.projects);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load projects");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleDelete(id: string) {
    try {
      await workerForgeApi.deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between border-b border-border pb-4">
        <div>
          <h1 className="text-xl font-semibold text-white">Projects</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Manage imported web repositories, compatibility reports, and Cloudflare Workers migrations.
          </p>
        </div>
        <Link
          href="/projects/new"
          className="px-3.5 py-2 text-xs font-semibold rounded bg-accent text-slate-950 hover:bg-accentMuted"
        >
          + New Migration
        </Link>
      </div>

      {error && (
        <Card className="p-3 border-red-800 bg-red-950/40 text-red-200 text-xs font-mono">
          {error}
        </Card>
      )}

      <Card className="overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-xs font-mono text-slate-400">
            Loading projects...
          </div>
        ) : projects.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <div className="text-sm text-slate-300">No projects found</div>
            <Link
              href="/projects/new"
              className="inline-block text-xs font-mono text-accent hover:underline"
            >
              Create & import a project →
            </Link>
          </div>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="bg-panelAlt border-b border-border text-xs font-mono text-slate-400">
              <tr>
                <th className="py-2.5 px-4">NAME</th>
                <th className="py-2.5 px-4">DETECTED ADAPTER</th>
                <th className="py-2.5 px-4">IMPORT METHOD</th>
                <th className="py-2.5 px-4">FILES</th>
                <th className="py-2.5 px-4">STATUS</th>
                <th className="py-2.5 px-4 text-right">ACTIONS</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {projects.map((p) => (
                <tr key={p.id} className="hover:bg-panelAlt/40">
                  <td className="py-3 px-4">
                    <div className="font-medium text-white">{p.name}</div>
                    {p.description && (
                      <div className="text-xs text-slate-500">{p.description}</div>
                    )}
                  </td>
                  <td className="py-3 px-4">
                    <Badge tone="accent">{p.primaryFramework}</Badge>
                  </td>
                  <td className="py-3 px-4 font-mono text-xs text-slate-400">
                    {p.sourceType ?? "none"}
                  </td>
                  <td className="py-3 px-4 font-mono text-xs text-slate-300">
                    {p.fileCount} ({(p.totalSizeBytes / 1024).toFixed(1)} KB)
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
                  <td className="py-3 px-4 text-right space-x-2">
                    <Link
                      href={`/projects/${p.id}`}
                      className="px-2.5 py-1 text-xs font-mono rounded bg-panelAlt border border-border text-slate-200 hover:border-slate-500"
                    >
                      Analyze / Migrate
                    </Link>
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => handleDelete(p.id)}
                    >
                      Delete
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
