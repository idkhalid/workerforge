import type {
  AIMigrationTaskInput,
  AIMigrationTaskResult,
  AIUsageRecord,
  MigrationConfig,
  OptionalAIService
} from "@workerforge/shared";
import { buildSecureMigrationPrompts } from "../prompts/index.js";
import { validateAIStructuredPatch } from "../patch-validator/index.js";
import type { AIProvider, MigrationTask } from "../providers/index.js";

export interface AIOrchestratorOptions {
  provider: AIProvider | null;
  enabled?: boolean;
  maxRetries?: number;
}

/**
 * Bounded-retry AI migration orchestrator implementing OptionalAIService.
 * Guarantees that invalid patches, timeouts, or unavailable providers never corrupt
 * deterministic migration output or enter infinite repair loops.
 */
export class AIOrchestratorService implements OptionalAIService {
  private readonly provider: AIProvider | null;
  private readonly enabled: boolean;
  private readonly maxRetries: number;

  constructor(options: AIOrchestratorOptions) {
    this.provider = options.provider;
    this.enabled = options.enabled ?? Boolean(options.provider);
    this.maxRetries = Math.max(0, Math.min(options.maxRetries ?? 2, 5));
  }

  async isConfiguredAndAvailable(
    config?: MigrationConfig["ai"]
  ): Promise<boolean> {
    if (!this.enabled || !this.provider) return false;
    if (config && config.enabled === false) return false;
    try {
      return await this.provider.isAvailable();
    } catch {
      return false;
    }
  }

  async executeTask(
    taskInput: AIMigrationTaskInput,
    config?: MigrationConfig["ai"]
  ): Promise<AIMigrationTaskResult> {
    const available = await this.isConfiguredAndAvailable(config);
    if (!available || !this.provider) {
      return {
        status: "unavailable",
        rejectionReason: "AI provider is disabled, unconfigured, or unreachable"
      };
    }

    const prompts = buildSecureMigrationPrompts(taskInput);
    const fullTask: MigrationTask = {
      ...taskInput,
      systemPrompt: prompts.systemPrompt,
      userPrompt: prompts.userPrompt
    };

    const maxAttempts = 1 + this.maxRetries;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalDurationMs = 0;
    let lastErrorReason = "Unknown AI failure";
    let lastModel = config?.model || "unknown";
    let encounteredNetworkFailure = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptStart = Date.now();
      try {
        const res = await this.provider.generateMigration(fullTask);
        lastModel = res.model;
        totalPromptTokens += res.promptTokens;
        totalCompletionTokens += res.completionTokens;
        totalDurationMs += res.durationMs;

        const verdict = validateAIStructuredPatch({
          rawResponseText: res.rawText,
          expectedTargetFile: taskInput.targetFile
        });

        if (!verdict.valid || !verdict.patch) {
          lastErrorReason = verdict.reason ?? "Patch rejected by AST validator";
          encounteredNetworkFailure = false;
          // Append validator feedback on retry within bounded attempts
          fullTask.userPrompt = `${prompts.userPrompt}\n\n[VALIDATOR FEEDBACK FROM PREVIOUS ATTEMPT]: ${lastErrorReason}. Fix the JSON patch strictly.`;
          continue;
        }

        const usage: AIUsageRecord = {
          provider: this.provider.id,
          model: res.model,
          taskId: taskInput.taskId,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens: totalPromptTokens + totalCompletionTokens,
          durationMs: totalDurationMs,
          succeeded: true
        };

        const isIncomplete =
          !verdict.patch.complete ||
          verdict.patch.unresolvedBehaviors.length > 0;

        return {
          status: isIncomplete ? "incomplete" : "applied",
          patch: verdict.patch,
          usage
        };
      } catch (err) {
        totalDurationMs += Math.max(1, Date.now() - attemptStart);
        encounteredNetworkFailure = true;
        lastErrorReason =
          err instanceof Error ? err.message : "AI provider request failed";
      }
    }

    const failedUsage: AIUsageRecord = {
      provider: this.provider.id,
      model: lastModel,
      taskId: taskInput.taskId,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens: totalPromptTokens + totalCompletionTokens,
      durationMs: totalDurationMs,
      succeeded: false,
      errorMessage: lastErrorReason
    };

    return {
      status: encounteredNetworkFailure ? "failed" : "rejected",
      rejectionReason: lastErrorReason,
      usage: failedUsage
    };
  }
}
