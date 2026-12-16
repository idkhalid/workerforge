import type {
  AnalysisResult,
  DetectionResult,
  FileTransformationPatch,
  FrameworkAdapter,
  MigrationPlan,
  ProjectContext,
  TransformationLogEntry,
  TransformationResult,
  ValidationResult
} from "@workerforge/shared";
import {
  shouldCopyAsPublicAsset,
  transformStaticAssetFile,
  validateGeneratedStaticBundle
} from "../shared-static.js";

export class VueAdapter implements FrameworkAdapter {
  public readonly id = "vue" as const;
  public readonly name = "Vue SPA";
  public readonly priority = "P2" as const;
  public readonly supportedFeatures = [
    "Vue SPA static assets with single-page-application fallback routing",
    "Vite build output hosting via Workers Static Assets"
  ];
  public readonly unsupportedFeatures = [
    "Node-coupled Nuxt SSR servers without Nitro cloudflare-module preset"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const hasVue =
      project.dependencies.some((d) => d.name === "vue") ||
      project.files.some((f) => f.relativePath.endsWith(".vue"));
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected: hasVue,
      confidence: hasVue ? "high" : "low",
      priority: this.priority,
      evidence: hasVue ? ["Detected Vue dependency or .vue SFC components"] : []
    };
  }

  async analyze(project: ProjectContext): Promise<AnalysisResult> {
    return {
      projectId: project.projectId,
      detectedLanguages: project.languages,
      primaryFramework: this.id,
      frameworks: project.detectedFrameworks,
      dependencies: project.dependencies,
      entrypoints: project.entrypoints,
      routes: [],
      issues: [],
      issueCounts: { compatible: project.files.length, requiresMigration: 0, unsupported: 0 },
      databaseMappings: [],
      storageMappings: [],
      summary: `Vue SPA project (${project.files.length} file(s)).`
    };
  }

  async plan(project: ProjectContext): Promise<MigrationPlan> {
    return {
      projectId: project.projectId,
      adapterId: this.id,
      mode: project.config.mode,
      tasks: [],
      bindings: {
        staticAssets: true,
        nodejsCompat: false,
        spaFallback: true,
        d1Databases: [],
        hyperdriveConfigs: [],
        r2Buckets: [],
        kvNamespaces: [],
        durableObjects: [],
        envVars: []
      },
      manualActionItems: []
    };
  }

  async transform(
    project: ProjectContext,
    _plan: MigrationPlan
  ): Promise<TransformationResult> {
    const logs: TransformationLogEntry[] = [];
    const patches: FileTransformationPatch[] = [];

    for (const file of project.files) {
      if (shouldCopyAsPublicAsset(project, file)) {
        patches.push(transformStaticAssetFile(file, logs));
      } else if (file.relativePath.endsWith(".vue") && file.content !== undefined) {
        patches.push({
          targetFile: `spa-source/${file.relativePath}`,
          sourceFile: file.relativePath,
          operation: "copy",
          content: file.content,
          appliedBy: "deterministic",
          ruleIds: ["vue:preserve-sfc-source"],
          notes: [
            "Vue SFC preserved under spa-source/; run Vite build targeting public/ before deployment."
          ],
          requiresManualReview: true
        });
      }
    }

    if (!patches.some((p) => p.targetFile === "public/index.html")) {
      patches.push({
        targetFile: "public/index.html",
        operation: "create",
        content: `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8"><title>${project.projectName}</title></head>\n<body><div id="app"></div></body>\n</html>\n`,
        appliedBy: "deterministic",
        ruleIds: ["vue:spa-index-shell"],
        notes: ["Generated SPA fallback public/index.html shell"],
        requiresManualReview: true
      });
    }

    return {
      patches,
      logs,
      unresolvedIssues: [],
      aiTasksAttempted: 0,
      aiTasksSucceeded: 0,
      aiTasksFallback: 0,
      aiUsage: []
    };
  }

  async validate(
    project: ProjectContext,
    generatedFiles?: Map<string, string>
  ): Promise<ValidationResult> {
    const plan = await this.plan(project);
    return validateGeneratedStaticBundle(plan, generatedFiles);
  }
}
