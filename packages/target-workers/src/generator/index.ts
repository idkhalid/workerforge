import {
  createUnifiedDiff,
  type AnalysisResult,
  type FileDiffEntry,
  type FileTransformationPatch,
  type MigrationPlan,
  type ProjectContext,
  type TransformationResult
} from "@workerforge/shared";
import { generateWranglerJsonc } from "../bindings/index.js";
import { generateRuntimeEnvTypes } from "../runtime/index.js";
import {
  generateDevVarsExample,
  generateMigrationReportMarkdown,
  generateRouterSource,
  generateTargetPackageJson,
  generateTargetReadmeMarkdown,
  generateTargetTsconfigJson,
  generateWorkerEntrypointSource,
  type RegisteredRouteHandler,
  type UrlRewriteRule
} from "../templates/index.js";

export interface AssembledWorkersProject {
  files: Map<string, FileTransformationPatch>;
  diffs: FileDiffEntry[];
}

export function assembleWorkersProject(params: {
  project: ProjectContext;
  analysis: AnalysisResult;
  plan: MigrationPlan;
  adapterResult: TransformationResult;
  routeHandlers?: RegisteredRouteHandler[];
  urlRewrites?: UrlRewriteRule[];
  delegatedEntrypointImport?: string;
}): AssembledWorkersProject {
  const {
    project,
    analysis,
    plan,
    adapterResult,
    routeHandlers = [],
    urlRewrites = [],
    delegatedEntrypointImport
  } = params;

  const files = new Map<string, FileTransformationPatch>();
  for (const patch of adapterResult.patches) {
    files.set(patch.targetFile, patch);
  }

  // 1. Runtime Env types (src/lib/env.ts)
  files.set("src/lib/env.ts", {
    targetFile: "src/lib/env.ts",
    operation: "create",
    content: generateRuntimeEnvTypes(plan.bindings),
    appliedBy: "generator",
    ruleIds: ["workers:env-types"],
    notes: [],
    requiresManualReview: false
  });

  // 2. Router (only generated when routeHandlers are present and not using a single delegated entrypoint)
  const hasRouter =
    (routeHandlers.length > 0 || urlRewrites.length > 0) &&
    !delegatedEntrypointImport;
  if (hasRouter) {
    files.set("src/router/index.ts", {
      targetFile: "src/router/index.ts",
      operation: "create",
      content: generateRouterSource(routeHandlers, urlRewrites),
      appliedBy: "generator",
      ruleIds: ["workers:router"],
      notes: [],
      requiresManualReview: false
    });
  }

  // 3. Entrypoint (src/index.ts) — unless adapter already produced a custom src/index.ts
  if (!files.has("src/index.ts")) {
    files.set("src/index.ts", {
      targetFile: "src/index.ts",
      operation: "create",
      content: generateWorkerEntrypointSource({
        bindings: plan.bindings,
        hasRouter,
        delegatedEntrypointImport
      }),
      appliedBy: "generator",
      ruleIds: ["workers:entrypoint"],
      notes: [],
      requiresManualReview: false
    });
  }

  // 4. wrangler.jsonc
  const hasCustom404Page = files.has("public/404.html");
  const hasD1Migrations = [...files.keys()].some((k) => k.startsWith("migrations/"));
  const dynamicRoutes: string[] = [];
  for (const h of routeHandlers) {
    for (const r of h.routes) {
      for (const p of r.paths) {
        dynamicRoutes.push(p);
      }
    }
  }
  if (delegatedEntrypointImport && plan.bindings.staticAssets) {
    dynamicRoutes.push("/api/*");
  }

  files.set("wrangler.jsonc", {
    targetFile: "wrangler.jsonc",
    operation: "create",
    content: generateWranglerJsonc({
      projectName: project.projectName,
      bindings: plan.bindings,
      hasCustom404Page,
      dynamicRoutes,
      hasD1Migrations
    }),
    appliedBy: "generator",
    ruleIds: ["workers:wrangler-config"],
    notes: [],
    requiresManualReview:
      plan.bindings.d1Databases.length > 0 ||
      plan.bindings.hyperdriveConfigs.length > 0 ||
      plan.bindings.kvNamespaces.length > 0
  });

  // 5. package.json & tsconfig.json
  files.set("package.json", {
    targetFile: "package.json",
    operation: "create",
    content: generateTargetPackageJson(project.projectName),
    appliedBy: "generator",
    ruleIds: ["workers:package-json"],
    notes: [],
    requiresManualReview: false
  });

  files.set("tsconfig.json", {
    targetFile: "tsconfig.json",
    operation: "create",
    content: generateTargetTsconfigJson(),
    appliedBy: "generator",
    ruleIds: ["workers:tsconfig"],
    notes: [],
    requiresManualReview: false
  });

  // 6. Optional .dev.vars.example
  const devVars = generateDevVarsExample(plan.bindings);
  if (devVars) {
    files.set(".dev.vars.example", {
      targetFile: ".dev.vars.example",
      operation: "create",
      content: devVars,
      appliedBy: "generator",
      ruleIds: ["workers:dev-vars-example"],
      notes: [],
      requiresManualReview: false
    });
  }

  // 7. README.md & MIGRATION_REPORT.md
  const manualPatchesCount = [...files.values()].filter(
    (p) => p.requiresManualReview && p.targetFile !== "wrangler.jsonc"
  ).length;
  const totalManualActions = plan.manualActionItems.length + manualPatchesCount;

  files.set("README.md", {
    targetFile: "README.md",
    operation: "create",
    content: generateTargetReadmeMarkdown({
      projectName: project.projectName,
      bindings: plan.bindings,
      primaryFramework: analysis.primaryFramework,
      hasD1Migrations,
      hasPublicConfigJs: files.has("public/config.js"),
      manualActionCount: totalManualActions
    }),
    appliedBy: "generator",
    ruleIds: ["workers:readme"],
    notes: [],
    requiresManualReview: false
  });

  const combinedTransformation: TransformationResult = {
    ...adapterResult,
    patches: [...files.values()]
  };

  files.set("MIGRATION_REPORT.md", {
    targetFile: "MIGRATION_REPORT.md",
    operation: "create",
    content: generateMigrationReportMarkdown({
      projectName: project.projectName,
      analysis,
      plan,
      transformation: combinedTransformation
    }),
    appliedBy: "generator",
    ruleIds: ["workers:migration-report"],
    notes: [],
    requiresManualReview: false
  });

  // 8. Compute source-to-target unified diffs for every text patch
  const sourceByPath = new Map(project.files.map((f) => [f.relativePath, f]));
  const diffs: FileDiffEntry[] = [];

  for (const patch of files.values()) {
    if (patch.binaryBase64) continue;
    const sourceFileObj = patch.sourceFile ? sourceByPath.get(patch.sourceFile) : undefined;
    const oldContent = sourceFileObj?.content ?? "";
    const oldPath = patch.sourceFile ?? "/dev/null";

    const computed = createUnifiedDiff({
      oldPath,
      newPath: patch.targetFile,
      oldContent,
      newContent: patch.content
    });

    diffs.push({
      sourceFile: patch.sourceFile,
      targetFile: patch.targetFile,
      status: patch.requiresManualReview
        ? "manual_review"
        : patch.operation === "copy"
          ? "copied"
          : patch.sourceFile
            ? "modified"
            : "added",
      appliedBy: patch.appliedBy,
      unifiedDiff: computed.unifiedDiff,
      additions: computed.additions,
      deletions: computed.deletions
    });
  }

  return { files, diffs };
}
