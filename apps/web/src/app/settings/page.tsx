"use client";

import React, { useEffect, useState } from "react";
import { Card, Badge, Button } from "@/components/ui";
import { workerForgeApi } from "@/lib/api-client";

export default function SettingsPage() {
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState("openai-compatible");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [hasApiKey, setHasApiKey] = useState(false);

  const [providers, setProviders] = useState<
    Array<{
      id: string;
      name: string;
      defaultBaseUrl: string;
      requiresApiKey: boolean;
    }>
  >([]);
  const [usageTotals, setUsageTotals] = useState({
    requests: 0,
    succeeded: 0,
    totalTokens: 0
  });

  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const [{ settings }, prov, usage] = await Promise.all([
          workerForgeApi.getAISettings(),
          workerForgeApi.getAIProviders(),
          workerForgeApi.getAIUsage()
        ]);
        setEnabled(settings.enabled);
        setProvider(settings.provider || "openai-compatible");
        setModel(settings.model || "");
        setBaseUrl(settings.baseUrl || "https://api.openai.com/v1");
        setHasApiKey(settings.hasApiKey);
        setProviders(prov.providers);
        setUsageTotals(usage.totals);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load settings");
      }
    })();
  }, []);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const payload: {
        enabled: boolean;
        provider: string;
        model: string;
        baseUrl?: string;
        apiKey?: string;
      } = {
        enabled,
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim()
      };
      if (apiKey.trim().length > 0) {
        payload.apiKey = apiKey.trim();
      }
      const res = await workerForgeApi.updateAISettings(payload);
      setHasApiKey(res.settings.hasApiKey);
      setApiKey("");
      setSavedNotice("Optional AI provider settings saved (credentials encrypted at rest).");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="border-b border-border pb-4">
        <div className="flex items-center gap-2 mb-1.5">
          <Badge tone="success">AI IS STRICTLY OPTIONAL</Badge>
          <Badge tone="neutral">AES-256-GCM CREDENTIAL ENCRYPTION</Badge>
        </div>
        <h1 className="text-xl font-semibold text-white">
          Platform & Optional AI Settings
        </h1>
        <p className="text-xs text-slate-400 mt-1">
          WorkerForge executes scanning, AST compatibility analysis, deterministic migrations, Wrangler validation, and ZIP export with zero AI configuration. Configure a provider below only if you want optional AI-Assisted semantic migrations.
        </p>
      </div>

      {error && (
        <Card className="p-3 border-red-800 bg-red-950/40 text-red-200 text-xs font-mono">
          {error}
        </Card>
      )}
      {savedNotice && (
        <Card className="p-3 border-emerald-800 bg-emerald-950/40 text-emerald-200 text-xs font-mono">
          {savedNotice}
        </Card>
      )}

      <Card className="p-6">
        <form onSubmit={handleSave} className="space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-border">
            <div>
              <div className="text-sm font-medium text-white">
                Enable Optional AI-Assisted Migration
              </div>
              <div className="text-xs text-slate-400">
                When disabled, all projects run exclusively through the Deterministic AST Engine.
              </div>
            </div>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-orange-500"
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="block text-xs font-mono text-slate-300">
                PROVIDER ADAPTER
              </label>
              <select
                value={provider}
                onChange={(e) => {
                  const next = e.target.value;
                  setProvider(next);
                  const found = providers.find((p) => p.id === next);
                  if (found) setBaseUrl(found.defaultBaseUrl);
                }}
                className="w-full px-3 py-2 text-sm rounded bg-canvas border border-border text-white"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-mono text-slate-300">
                MODEL IDENTIFIER
              </label>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="e.g. gpt-4o-mini or qwen2.5-coder:14b"
                className="w-full px-3 py-2 text-sm font-mono rounded bg-canvas border border-border text-white"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="block text-xs font-mono text-slate-300">
              ENDPOINT BASE URL
            </label>
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="w-full px-3 py-2 text-sm font-mono rounded bg-canvas border border-border text-white"
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-mono text-slate-300">
                API KEY (WRITE-ONLY, NEVER RETURNED VIA API)
              </label>
              {hasApiKey && (
                <Badge tone="success">STORED ENCRYPTED AT REST</Badge>
              )}
            </div>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                hasApiKey
                  ? "Leave blank to keep stored key, or enter new key to rotate"
                  : "sk-..."
              }
              className="w-full px-3 py-2 text-sm font-mono rounded bg-canvas border border-border text-white"
            />
          </div>

          <div className="flex justify-end pt-2">
            <Button type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save Optional AI Settings"}
            </Button>
          </div>
        </form>
      </Card>

      <Card className="p-5 space-y-3">
        <div className="text-xs font-mono text-slate-400">
          AI TOKEN USAGE TRACKING
        </div>
        <div className="grid grid-cols-3 gap-4 text-xs font-mono">
          <div className="p-3 rounded bg-canvas border border-border">
            <div className="text-slate-500">TASKS EXECUTED</div>
            <div className="text-lg font-bold text-white mt-0.5">
              {usageTotals.requests}
            </div>
          </div>
          <div className="p-3 rounded bg-canvas border border-border">
            <div className="text-slate-500">VALIDATED PATCHES</div>
            <div className="text-lg font-bold text-emerald-400 mt-0.5">
              {usageTotals.succeeded}
            </div>
          </div>
          <div className="p-3 rounded bg-canvas border border-border">
            <div className="text-slate-500">TOTAL TOKENS</div>
            <div className="text-lg font-bold text-white mt-0.5">
              {usageTotals.totalTokens}
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}
