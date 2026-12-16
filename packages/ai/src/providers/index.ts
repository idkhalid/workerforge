import type { AIMigrationTaskInput, AIStructuredPatchOutput } from "@workerforge/shared";

export interface MigrationTask extends AIMigrationTaskInput {
  systemPrompt: string;
  userPrompt: string;
}

export interface AIMigrationResult {
  rawText: string;
  parsedPatch?: AIStructuredPatchOutput;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  provider: string;
  model: string;
}

export interface AIProvider {
  id: string;
  name: string;
  isAvailable(): Promise<boolean>;
  generateMigration(task: MigrationTask): Promise<AIMigrationResult>;
}

export interface OpenAICompatibleProviderOptions {
  id?: string;
  name?: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  requiresApiKey?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Vendor-agnostic OpenAI-compatible chat completions provider
 * (works with OpenAI, OpenRouter, Gemini OpenAI endpoint, and local Ollama).
 */
export class OpenAICompatibleAIProvider implements AIProvider {
  public readonly id: string;
  public readonly name: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly requiresApiKey: boolean;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.id = options.id ?? "openai-compatible";
    this.name = options.name ?? "OpenAI-Compatible Provider";
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? "";
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.requiresApiKey = options.requiresApiKey ?? true;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  async isAvailable(): Promise<boolean> {
    if (!this.baseUrl || !this.model) return false;
    if (this.requiresApiKey && !this.apiKey) return false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, 5000));
    try {
      const headers: Record<string, string> = {};
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await this.fetchFn(`${this.baseUrl}/models`, {
        method: "GET",
        headers,
        signal: controller.signal
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async generateMigration(task: MigrationTask): Promise<AIMigrationResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json"
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: task.systemPrompt },
            { role: "user", content: task.userPrompt }
          ]
        })
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(
          `AI provider HTTP ${response.status}: ${errBody.slice(0, 200)}`
        );
      }

      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const rawText = payload.choices?.[0]?.message?.content ?? "";
      const promptTokens = payload.usage?.prompt_tokens ?? 0;
      const completionTokens = payload.usage?.completion_tokens ?? 0;
      const totalTokens =
        payload.usage?.total_tokens ?? promptTokens + completionTokens;

      return {
        rawText,
        promptTokens,
        completionTokens,
        totalTokens,
        durationMs: Date.now() - start,
        provider: this.id,
        model: this.model
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export type MockAIResponder = (
  task: MigrationTask,
  attempt: number
) => Promise<string | AIStructuredPatchOutput> | string | AIStructuredPatchOutput;

/**
 * Deterministic mock AI provider for offline unit, integration, and E2E testing.
 */
export class MockAIProvider implements AIProvider {
  public readonly id = "mock-ai";
  public readonly name = "Mock AI Provider";
  public available: boolean;
  public calls: MigrationTask[] = [];
  private readonly responder: MockAIResponder;
  private attemptCounter = new Map<string, number>();

  constructor(options: { available?: boolean; responder: MockAIResponder }) {
    this.available = options.available ?? true;
    this.responder = options.responder;
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async generateMigration(task: MigrationTask): Promise<AIMigrationResult> {
    const start = Date.now();
    this.calls.push(task);
    const attempt = (this.attemptCounter.get(task.taskId) ?? 0) + 1;
    this.attemptCounter.set(task.taskId, attempt);

    const output = await this.responder(task, attempt);
    const rawText =
      typeof output === "string" ? output : JSON.stringify(output, null, 2);

    return {
      rawText,
      promptTokens: Math.ceil((task.systemPrompt.length + task.userPrompt.length) / 4),
      completionTokens: Math.ceil(rawText.length / 4),
      totalTokens:
        Math.ceil((task.systemPrompt.length + task.userPrompt.length + rawText.length) / 4),
      durationMs: Math.max(1, Date.now() - start),
      provider: this.id,
      model: "mock-semantic-migrator-v1"
    };
  }
}
