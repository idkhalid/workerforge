import { API_BASE_URL } from "./utils";
import type {
  AnalysisResult,
  FileDiffEntry,
  FrameworkId,
  MigrationMode,
  MigrationPlan,
  SourceType,
  TransformationLogEntry,
  ValidationResult
} from "@workerforge/shared/types";

const TOKEN_STORAGE_KEY = "workerforge_auth_token";

export interface ProjectRecord {
  id: string;
  userId: string;
  name: string;
  description: string;
  sourceType: SourceType | null;
  sourceRepoUrl: string | null;
  sourceBranch: string | null;
  primaryFramework: FrameworkId;
  status: string;
  fileCount: number;
  totalSizeBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface AnalysisRecord extends AnalysisResult {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  errorMessage?: string | null;
  createdAt: string;
  completedAt?: string | null;
}

export interface MigrationTaskRow {
  id: string;
  migrationId: string;
  title: string;
  sourceFile: string | null;
  targetFile: string;
  strategy: string;
  appliedBy: string;
  status: string;
  requiresManualReview: boolean;
  notes: string[];
}

export interface MigrationRecord {
  id: string;
  projectId: string;
  analysisId: string | null;
  mode: MigrationMode;
  status:
    | "queued"
    | "planning"
    | "transforming"
    | "validating"
    | "exporting"
    | "completed"
    | "completed_with_warnings"
    | "failed";
  plan: MigrationPlan | null;
  validationResult: ValidationResult | null;
  logs: TransformationLogEntry[];
  exportArtifactId: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setStoredToken(token: string): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export async function ensureAuthToken(): Promise<string> {
  const existing = getStoredToken();
  if (existing) {
    const check = await fetch(`${API_BASE_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${existing}` }
    }).catch(() => null);
    if (check && check.ok) return existing;
  }

  const devRes = await fetch(`${API_BASE_URL}/api/auth/dev-session`, {
    method: "POST"
  });
  if (!devRes.ok) {
    throw new Error("Authentication required. Please sign in via Settings.");
  }
  const data = (await devRes.json()) as { token: string };
  setStoredToken(data.token);
  return data.token;
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const token = await ensureAuthToken();
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `API HTTP ${res.status}`);
  }

  return (await res.json()) as T;
}

export const workerForgeApi = {
  async getHealth() {
    const res = await fetch(`${API_BASE_URL}/api/health`);
    if (!res.ok) throw new Error("API offline");
    return (await res.json()) as {
      status: string;
      version: string;
      drivers: { database: string; storage: string; queue: string };
      ai: { envEnabled: boolean; optional: boolean };
    };
  },

  async listProjects() {
    return apiFetch<{ projects: ProjectRecord[] }>("/api/projects");
  },

  async createProject(payload: { name: string; description?: string }) {
    return apiFetch<{ project: ProjectRecord }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  async getProject(id: string) {
    return apiFetch<{ project: ProjectRecord }>(`/api/projects/${id}`);
  },

  async deleteProject(id: string) {
    return apiFetch<{ deleted: boolean }>(`/api/projects/${id}`, {
      method: "DELETE"
    });
  },

  async listProjectFiles(id: string) {
    return apiFetch<{
      files: Array<{
        id: string;
        relativePath: string;
        language: string;
        sizeBytes: number;
        isBinary: boolean;
      }>;
    }>(`/api/projects/${id}/files`);
  },

  async uploadProjectZip(id: string, file: File) {
    const fd = new FormData();
    fd.append("file", file);
    return apiFetch<{ project: ProjectRecord }>(`/api/projects/${id}/upload`, {
      method: "POST",
      body: fd
    });
  },

  async importProjectGithub(id: string, repoUrl: string, branch?: string) {
    return apiFetch<{ project: ProjectRecord }>(`/api/projects/${id}/github`, {
      method: "POST",
      body: JSON.stringify({ repoUrl, ...(branch ? { branch } : {}) })
    });
  },

  async triggerAnalysis(id: string) {
    return apiFetch<{ analysisId: string; status: string }>(
      `/api/projects/${id}/analyze`,
      { method: "POST" }
    );
  },

  async getAnalysis(id: string) {
    return apiFetch<{
      analysis: AnalysisRecord;
      previewPlan: MigrationPlan | null;
    }>(`/api/projects/${id}/analysis`);
  },

  async startMigration(
    projectId: string,
    payload: {
      mode: MigrationMode;
      ai?: { enabled: boolean; provider?: string; model?: string };
    }
  ) {
    return apiFetch<{ migrationId: string; status: string }>(
      `/api/projects/${projectId}/migrations`,
      {
        method: "POST",
        body: JSON.stringify(payload)
      }
    );
  },

  async listProjectMigrations(projectId: string) {
    return apiFetch<{
      migrations: Array<{
        id: string;
        mode: MigrationMode;
        status: string;
        createdAt: string;
        completedAt: string | null;
      }>;
    }>(`/api/projects/${projectId}/migrations`);
  },

  async getMigration(migrationId: string) {
    return apiFetch<{
      migration: MigrationRecord;
      project: ProjectRecord;
      tasks: MigrationTaskRow[];
      exportArtifact: {
        id: string;
        fileName: string;
        sizeBytes: number;
        sha256: string;
        expiresAt: string;
      } | null;
    }>(`/api/migrations/${migrationId}`);
  },

  async getMigrationLogs(migrationId: string) {
    return apiFetch<{
      migrationId: string;
      status: string;
      logs: TransformationLogEntry[];
    }>(`/api/migrations/${migrationId}/logs`);
  },

  async getMigrationDiff(migrationId: string) {
    return apiFetch<{
      migrationId: string;
      diffs: FileDiffEntry[];
    }>(`/api/migrations/${migrationId}/diff`);
  },

  async revalidateMigration(migrationId: string) {
    return apiFetch<{ migrationId: string; status: string }>(
      `/api/migrations/${migrationId}/validate`,
      { method: "POST" }
    );
  },

  async getExportDownloadUrl(migrationId: string): Promise<string> {
    const token = await ensureAuthToken();
    return `${API_BASE_URL}/api/migrations/${migrationId}/export?token=${encodeURIComponent(
      token
    )}`;
  },

  async getAISettings() {
    return apiFetch<{
      settings: {
        enabled: boolean;
        provider: string;
        model: string;
        baseUrl: string;
        hasApiKey: boolean;
        configured: boolean;
      };
    }>("/api/settings/ai");
  },

  async updateAISettings(payload: {
    enabled: boolean;
    provider: string;
    model: string;
    baseUrl?: string;
    apiKey?: string;
  }) {
    return apiFetch<{
      settings: {
        enabled: boolean;
        provider: string;
        model: string;
        baseUrl: string;
        hasApiKey: boolean;
        configured: boolean;
      };
    }>("/api/settings/ai", {
      method: "PUT",
      body: JSON.stringify(payload)
    });
  },

  async getAIProviders() {
    return apiFetch<{
      providers: Array<{
        id: string;
        name: string;
        defaultBaseUrl: string;
        requiresApiKey: boolean;
      }>;
    }>("/api/settings/ai/providers");
  },

  async getAIUsage() {
    return apiFetch<{
      totals: {
        requests: number;
        succeeded: number;
        totalPromptTokens: number;
        totalCompletionTokens: number;
        totalTokens: number;
      };
      logs: Array<{
        id: string;
        taskId: string;
        provider: string;
        model: string;
        totalTokens: number;
        durationMs: number;
        succeeded: boolean;
        errorMessage: string | null;
        createdAt: string;
      }>;
    }>("/api/settings/ai/usage");
  }
};
