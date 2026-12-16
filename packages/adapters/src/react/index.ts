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

export class ReactAdapter implements FrameworkAdapter {
  public readonly id = "react" as const;
  public readonly name = "React SPA";
  public readonly priority = "P2" as const;
  public readonly supportedFeatures = [
    "React SPA static assets with single-page-application fallback routing",
    "Prebuilt dist/ or build/ static asset extraction",
    "Vite + @cloudflare/vite-plugin compatibility guidance"
  ];
  public readonly unsupportedFeatures = [
    "Custom Node SSR servers without edge-compatible React renderToReadableStream adaptation"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const hasReact = project.dependencies.some((d) => d.name === "react");
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected: hasReact,
      confidence: hasReact ? "high" : "low",
      priority: this.priority,
      evidence: hasReact ? ["package.json depends on 'react'"] : []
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
      summary: `React SPA project (${project.files.length} file(s)).`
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
      } else if (
        (file.relativePath.endsWith(".jsx") || file.relativePath.endsWith(".tsx")) &&
        file.content !== undefined
      ) {
        patches.push({
          targetFile: `spa-source/${file.relativePath}`,
          sourceFile: file.relativePath,
          operation: "copy",
          content: file.content,
          appliedBy: "deterministic",
          ruleIds: ["react:preserve-jsx-source"],
          notes: [
            "JSX/TSX source preserved under spa-source/; build SPA bundle into public/ via Vite before production deploy."
          ],
          requiresManualReview: true
        });
      }
    }

    if (!patches.some((p) => p.targetFile === "public/index.html")) {
      patches.push({
        targetFile: "public/index.html",
        operation: "create",
        content: `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8"><title>${project.projectName}</title></head>\n<body><div id="root"></div></body>\n</html>\n`,
        appliedBy: "deterministic",
        ruleIds: ["react:spa-index-shell"],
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
