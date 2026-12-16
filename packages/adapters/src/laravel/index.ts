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
import { generateManualMigrationStubTs } from "../php-native/index.js";
import {
  shouldCopyAsPublicAsset,
  transformStaticAssetFile,
  validateGeneratedStaticBundle
} from "../shared-static.js";

export class LaravelAdapter implements FrameworkAdapter {
  public readonly id = "laravel" as const;
  public readonly name = "Laravel (PHP Framework)";
  public readonly priority = "P3" as const;
  public readonly supportedFeatures = [
    "public/ static assets extraction (CSS, JS, images, fonts)",
    "SQL / schema compatibility reporting & D1 / Hyperdrive mapping recommendations",
    "Route & Controller architectural boundary reporting"
  ];
  public readonly unsupportedFeatures = [
    "Full PHP Artisan / Eloquent ORM / Service Container execution inside V8 Workers isolates",
    "Server-rendered Blade directives without TypeScript template rewriting"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const hasArtisan = project.files.some((f) => f.relativePath === "artisan");
    const hasLaravelDep = project.dependencies.some(
      (d) => d.name === "laravel/framework"
    );
    const detected = hasArtisan || hasLaravelDep;
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected,
      confidence: detected ? "high" : "low",
      priority: this.priority,
      evidence: detected ? ["Detected Laravel artisan / laravel/framework"] : []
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
      issueCounts: { compatible: 0, requiresMigration: project.files.length, unsupported: 0 },
      databaseMappings: [],
      storageMappings: [],
      summary: `Laravel framework project (${project.files.length} file(s)).`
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
      manualActionItems: [
        "Laravel full PHP runtime cannot execute natively inside Cloudflare Workers V8 isolates; migrate controllers to TypeScript Workers handlers (Hono) + D1/Hyperdrive, or host PHP runtime inside Cloudflare Containers."
      ]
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
      }
    }

    patches.push({
      targetFile: "src/handlers/laravel_app.ts",
      sourceFile: "routes/web.php",
      operation: "create",
      content: generateManualMigrationStubTs({
        sourcePath: "artisan",
        envImportPath: "../lib/env.js",
        reasons: [
          "Laravel PHP Service Container, Eloquent ORM, and Blade templates require manual or AI-assisted semantic refactoring to TypeScript Workers handlers + D1/Hyperdrive."
        ]
      }),
      appliedBy: "deterministic",
      ruleIds: ["laravel:manual-boundary-stub"],
      notes: [
        "Laravel controllers and Eloquent models require semantic migration to TypeScript Workers or Cloudflare Containers."
      ],
      requiresManualReview: true
    });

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

  getRouteMetadata(): { delegatedEntrypointImport: string } {
    return {
      delegatedEntrypointImport: "./handlers/laravel_app.js"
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
