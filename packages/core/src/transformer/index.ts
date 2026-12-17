import {
  defaultAdapterRegistry,
  StaticHtmlAdapter,
  type AdapterRegistry
} from "@workerforge/adapters";
import { analyzeSqlSource, parseBabelAst } from "@workerforge/parsers";
import {
  redactSecrets,
  sanitizeRelativePath,
  type AIUsageRecord,
  type AnalysisResult,
  type FileDiffEntry,
  type FileTransformationPatch,
  type MigrationPlan,
  type OptionalAIService,
  type ProjectContext,
  type TransformationLogEntry,
  type TransformationResult
} from "@workerforge/shared";
import {
  assembleWorkersProject,
  type RegisteredRouteHandler,
  type UrlRewriteRule
} from "@workerforge/target-workers";
import { phpFileToRoutePath } from "../analyzer/index.js";

export interface AdapterExtendedOutput {
  result: TransformationResult;
  routeHandlers?: RegisteredRouteHandler[];
  delegatedEntrypointImport?: string;
}

export interface AdapterWithRouteMetadata {
  getRouteMetadata?(
    project: ProjectContext,
    plan: MigrationPlan,
    patches: FileTransformationPatch[]
  ): {
    routeHandlers?: RegisteredRouteHandler[];
    urlRewrites?: UrlRewriteRule[];
    delegatedEntrypointImport?: string;
  };
}

export function validatePatchSyntax(patch: FileTransformationPatch): {
  valid: boolean;
  reason?: string;
} {
  try {
    sanitizeRelativePath(patch.targetFile);
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Invalid target file path"
    };
  }

  if (patch.binaryBase64) {
    return { valid: true };
  }

  if (patch.targetFile.endsWith(".ts") || patch.targetFile.endsWith(".tsx")) {
    try {
      parseBabelAst(patch.content, true);
    } catch (err) {
      return {
        valid: false,
        reason: `TypeScript AST validation failed: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  } else if (
    patch.targetFile.endsWith(".js") ||
    patch.targetFile.endsWith(".mjs") ||
    patch.targetFile.endsWith(".jsx")
  ) {
    try {
      parseBabelAst(patch.content, false);
    } catch (err) {
      return {
        valid: false,
        reason: `JavaScript AST validation failed: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  } else if (patch.targetFile.endsWith(".json")) {
    try {
      JSON.parse(patch.content);
    } catch (err) {
      return {
        valid: false,
        reason: `JSON validation failed: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  return { valid: true };
}

export interface ExecutedMigrationOutput {
  files: Map<string, FileTransformationPatch>;
  diffs: FileDiffEntry[];
  transformation: TransformationResult;
}

export async function executeMigrationTransformation(params: {
  project: ProjectContext;
  analysis: AnalysisResult;
  plan: MigrationPlan;
  registry?: AdapterRegistry;
  aiService?: OptionalAIService;
}): Promise<ExecutedMigrationOutput> {
  const {
    project,
    analysis,
    plan,
    registry = defaultAdapterRegistry,
    aiService
  } = params;

  const logs: TransformationLogEntry[] = [];
  const log = (
    level: TransformationLogEntry["level"],
    stage: string,
    message: string,
    filePath?: string
  ) => {
    logs.push({
      timestamp: new Date().toISOString(),
      stage,
      level,
      message,
      filePath
    });
  };

  log(
    "info",
    "init",
    `Starting migration in '${plan.mode}' mode using primary framework '${project.primaryFramework}'`
  );

  const adapter = registry.get(project.primaryFramework) ?? new StaticHtmlAdapter();

  // 1. Always execute deterministic adapter transformation first
  const adapterTransformation = await adapter.transform(project, plan);
  logs.push(...adapterTransformation.logs);

  const patchMap = new Map<string, FileTransformationPatch>();
  for (const patch of adapterTransformation.patches) {
    const check = validatePatchSyntax(patch);
    if (!check.valid) {
      log(
        "error",
        "patch-validator",
        `Rejected invalid deterministic patch for ${patch.targetFile}: ${check.reason}`,
        patch.targetFile
      );
      continue;
    }
    patchMap.set(patch.targetFile, patch);
  }

  // 2. Deterministic SQL -> D1 Migration script generation
  const sourceByPath = new Map(project.files.map((f) => [f.relativePath, f]));
  for (const task of plan.tasks) {
    if (
      task.sourceFile &&
      task.targetFile.startsWith("migrations/") &&
      !patchMap.has(task.targetFile)
    ) {
      const sqlSource = sourceByPath.get(task.sourceFile);
      if (sqlSource?.content) {
        const parsedSql = analyzeSqlSource(sqlSource.content, sqlSource.relativePath);
        patchMap.set(task.targetFile, {
          targetFile: task.targetFile,
          sourceFile: sqlSource.relativePath,
          operation: "create",
          content: `-- D1 Migration converted from ${sqlSource.relativePath}\n${parsedSql.d1CompatibleSql}\n`,
          appliedBy: "deterministic",
          ruleIds: ["sql:d1-ddl-transform"],
          notes: parsedSql.dialectNotes,
          requiresManualReview: parsedSql.dialectNotes.length > 0
        });
        log(
          "info",
          "deterministic-sql",
          `Generated D1 SQL migration ${task.targetFile} from ${sqlSource.relativePath}`,
          task.targetFile
        );
      }
    }
  }

  // 3. Optional AI-Assisted Semantic Transformation (STRICTLY OPTIONAL)
  let aiTasksAttempted = 0;
  let aiTasksSucceeded = 0;
  let aiTasksFallback = 0;
  const aiUsage: AIUsageRecord[] = [];

  const aiTasks = plan.tasks.filter((t) => t.strategy === "ai_semantic");
  if (plan.mode === "ai_assisted" && aiTasks.length > 0) {
    const available = aiService
      ? await aiService.isConfiguredAndAvailable(project.config.ai)
      : false;

    if (!available || !aiService) {
      log(
        "warn",
        "ai-orchestrator",
        `AI-assisted mode requested for ${aiTasks.length} task(s), but AI provider is unavailable or not configured. Continuing with deterministic/manual-review fallback.`
      );
      aiTasksFallback += aiTasks.length;
    } else {
      for (const task of aiTasks) {
        if (!task.sourceFile) continue;
        const srcFile = sourceByPath.get(task.sourceFile);
        if (!srcFile?.content) continue;

        aiTasksAttempted += 1;
        const baseline = patchMap.get(task.targetFile)?.content;
        const fileIssues = analysis.issues.filter(
          (i) => i.filePath === task.sourceFile
        );

        const aiResult = await aiService.executeTask(
          {
            taskId: task.id,
            sourceFile: srcFile.relativePath,
            targetFile: task.targetFile,
            sourceLanguage: srcFile.language,
            redactedSourceCode: redactSecrets(srcFile.content),
            deterministicBaselineCode: baseline,
            issues: fileIssues,
            bindings: plan.bindings,
            instructions:
              "Export an async function `handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>` using `import type { Env, ExecutionContext } from \"../lib/env.js\"` (adjust relative depth to `lib/env.js`). Do not import unsupported Node APIs."
          },
          project.config.ai
        );

        if (aiResult.usage) {
          aiUsage.push(aiResult.usage);
        }

        if (
          (aiResult.status === "applied" || aiResult.status === "incomplete") &&
          aiResult.patch
        ) {
          const candidatePatch: FileTransformationPatch = {
            targetFile: task.targetFile,
            sourceFile: srcFile.relativePath,
            operation: "create",
            content: aiResult.patch.transformedCode,
            appliedBy: "ai",
            ruleIds: ["ai:semantic-migration"],
            notes: [
              aiResult.patch.explanation,
              ...aiResult.patch.unresolvedBehaviors
            ],
            requiresManualReview:
              aiResult.status === "incomplete" ||
              !aiResult.patch.complete ||
              aiResult.patch.unresolvedBehaviors.length > 0
          };

          const check = validatePatchSyntax(candidatePatch);
          if (check.valid) {
            patchMap.set(task.targetFile, candidatePatch);
            aiTasksSucceeded += 1;
            log(
              aiResult.status === "incomplete" ? "warn" : "info",
              "ai-orchestrator",
              `Applied validated AI semantic patch for ${task.targetFile} (${
                candidatePatch.requiresManualReview ? "marked for review" : "complete"
              })`,
              task.targetFile
            );
          } else {
            aiTasksFallback += 1;
            log(
              "warn",
              "patch-validator",
              `Rejected invalid AI patch for ${task.targetFile}: ${check.reason}. Preserving safe deterministic fallback stub.`,
              task.targetFile
            );
          }
        } else {
          aiTasksFallback += 1;
          log(
            "warn",
            "ai-orchestrator",
            `AI task ${task.id} (${task.sourceFile}) did not produce a usable patch (${
              aiResult.rejectionReason ?? aiResult.status
            }). Preserving safe fallback stub.`,
            task.targetFile
          );
        }
      }
    }
  }

  // 4. Preserve original source files inside original-source/ whenever manual review is required (Rule 16)
  for (const patch of [...patchMap.values()]) {
    if (patch.requiresManualReview && patch.sourceFile) {
      const orig = sourceByPath.get(patch.sourceFile);
      if (orig?.content !== undefined) {
        const preservedTarget = `original-source/${orig.relativePath}`;
        if (!patchMap.has(preservedTarget)) {
          patchMap.set(preservedTarget, {
            targetFile: preservedTarget,
            sourceFile: orig.relativePath,
            operation: "copy",
            content: orig.content,
            appliedBy: "deterministic",
            ruleIds: ["core:preserve-original-source"],
            notes: ["Preserved original source file for manual migration reference"],
            requiresManualReview: false
          });
        }
      }
    }
  }

  // 5. Gather route metadata from adapter (or infer from handler patches)
  const finalPatches = [...patchMap.values()];
  const metaProvider = adapter as unknown as AdapterWithRouteMetadata;
  let routeHandlers: RegisteredRouteHandler[] = [];
  let urlRewrites: UrlRewriteRule[] = [];
  let delegatedEntrypointImport: string | undefined;

  if (typeof metaProvider.getRouteMetadata === "function") {
    const meta = metaProvider.getRouteMetadata(project, plan, finalPatches);
    routeHandlers = meta.routeHandlers ?? [];
    urlRewrites = meta.urlRewrites ?? [];
    delegatedEntrypointImport = meta.delegatedEntrypointImport;
  } else {
    // Default route inference for PHP handler patches if any exist
    let idx = 0;
    for (const p of finalPatches) {
      if (p.targetFile.startsWith("src/handlers/") && p.sourceFile?.endsWith(".php")) {
        idx += 1;
        const cleanRoute = phpFileToRoutePath(p.sourceFile);
        const rawPhpRoute = `/${p.sourceFile.replace(/^public\//, "")}`;
        const relImport = `../${p.targetFile
          .replace(/^src\//, "")
          .replace(/\.ts$/, ".js")}`;
        routeHandlers.push({
          importIdentifier: `phpHandler_${idx}`,
          importPath: relImport,
          routes: [
            {
              method: "ANY",
              paths: [...new Set([cleanRoute, rawPhpRoute])]
            }
          ]
        });
      }
    }
  }

  const unresolvedIssues = analysis.issues.filter(
    (iss) =>
      iss.classification === "unsupported" ||
      (!iss.deterministicMigrationAvailable &&
        (plan.mode === "deterministic" || aiTasksSucceeded === 0))
  );

  const preAssemblyResult: TransformationResult = {
    patches: finalPatches,
    logs,
    unresolvedIssues,
    aiTasksAttempted,
    aiTasksSucceeded,
    aiTasksFallback,
    aiUsage
  };

  // 6. Assemble complete Cloudflare Workers project & unified diffs
  const assembled = assembleWorkersProject({
    project,
    analysis,
    plan,
    adapterResult: preAssemblyResult,
    routeHandlers,
    urlRewrites,
    delegatedEntrypointImport
  });

  log(
    "info",
    "workers-generator",
    `Generated Cloudflare Workers project (${assembled.files.size} total file(s))`
  );

  return {
    files: assembled.files,
    diffs: assembled.diffs,
    transformation: {
      ...preAssemblyResult,
      patches: [...assembled.files.values()],
      logs
    }
  };
}
