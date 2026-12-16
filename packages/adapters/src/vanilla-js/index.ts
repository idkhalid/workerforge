import type {
  AnalysisResult,
  DetectionResult,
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

export class VanillaJsAdapter implements FrameworkAdapter {
  public readonly id = "vanilla-js" as const;
  public readonly name = "Vanilla JavaScript + HTML/CSS";
  public readonly priority = "P0" as const;
  public readonly supportedFeatures = [
    "ES Modules and browser scripts",
    "HTML5 + CSS3 static assets",
    "Browser Fetch, Web Storage, and DOM APIs",
    "Workers Static Assets edge delivery"
  ];
  public readonly unsupportedFeatures = [
    "Node.js server-only built-in modules imported inside browser scripts"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const htmlCount = project.languages.html ?? 0;
    const jsCount = (project.languages.javascript ?? 0) + (project.languages.typescript ?? 0);
    const phpCount = project.languages.php ?? 0;
    const detected = htmlCount > 0 && jsCount > 0 && phpCount === 0;
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected,
      confidence: detected ? "high" : "low",
      priority: this.priority,
      evidence: detected
        ? [`Found ${htmlCount} HTML file(s) and ${jsCount} client JS/TS module(s)`]
        : []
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
      summary: `Vanilla JavaScript web app with ${project.files.length} file(s).`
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
        spaFallback: false,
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
    const patches = project.files
      .filter((f) => shouldCopyAsPublicAsset(project, f))
      .map((file) => transformStaticAssetFile(file, logs));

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
