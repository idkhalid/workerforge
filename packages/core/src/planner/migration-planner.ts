import { analyzeJsOrTsSource, analyzePhpSource } from "@workerforge/parsers";
import {
  toWorkerSlug,
  type AnalysisResult,
  type MigrationPlan,
  type MigrationTaskSpec,
  type ProjectContext,
  type RequiredWorkersBindings
} from "@workerforge/shared";

const STATIC_ASSET_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".avif",
  ".woff",
  ".woff2",
  ".ttf",
  ".txt",
  ".xml",
  ".webmanifest"
]);

function hasStaticExtension(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  for (const ext of STATIC_ASSET_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function toPublicTarget(relPath: string): string {
  if (relPath.startsWith("public/")) return relPath;
  return `public/${relPath}`;
}

export async function createMigrationPlan(
  project: ProjectContext,
  analysis: AnalysisResult
): Promise<MigrationPlan> {
  const mode = project.config.mode;
  const aiRequested = Boolean(mode === "ai_assisted" && project.config.ai?.enabled !== false);
  const slug = toWorkerSlug(project.projectName);

  const bindings: RequiredWorkersBindings = {
    staticAssets: false,
    nodejsCompat: false,
    spaFallback:
      project.primaryFramework === "react" || project.primaryFramework === "vue",
    d1Databases: [],
    hyperdriveConfigs: [],
    r2Buckets: [],
    kvNamespaces: [],
    durableObjects: [],
    envVars: []
  };

  // Detect required bindings strictly from real analysis findings
  for (const dbMap of analysis.databaseMappings) {
    if (dbMap.targetService === "d1" && bindings.d1Databases.length === 0) {
      bindings.d1Databases.push({
        binding: "DB",
        databaseName: `${slug}-db`
      });
    } else if (
      dbMap.targetService === "hyperdrive" &&
      bindings.hyperdriveConfigs.length === 0
    ) {
      bindings.hyperdriveConfigs.push({ binding: "HYPERDRIVE" });
      bindings.nodejsCompat = true;
    }
  }

  for (const stMap of analysis.storageMappings) {
    if (
      (stMap.sourceType === "file_upload" || stMap.sourceType === "local_filesystem") &&
      bindings.r2Buckets.length === 0
    ) {
      bindings.r2Buckets.push({
        binding: "STORAGE",
        bucketName: `${slug}-storage`
      });
    }
    if (stMap.sourceType === "session_storage" && bindings.kvNamespaces.length === 0) {
      bindings.kvNamespaces.push({ binding: "SESSION_KV" });
    }
  }

  // Check Node built-in usage & env vars
  const envVarSet = new Set<string>();
  for (const file of project.files) {
    if (
      !file.isBinary &&
      file.content &&
      (file.language === "javascript" || file.language === "typescript")
    ) {
      const jsAst = analyzeJsOrTsSource(
        file.content,
        file.relativePath,
        file.language === "typescript"
      );
      for (const v of jsAst.envVarsReferenced) {
        envVarSet.add(v);
      }
      if (
        jsAst.imports.some((i) =>
          [
            "crypto",
            "node:crypto",
            "buffer",
            "node:buffer",
            "path",
            "node:path",
            "util",
            "node:util",
            "events",
            "node:events",
            "stream",
            "node:stream"
          ].includes(i.source)
        )
      ) {
        bindings.nodejsCompat = true;
      }
    }
  }
  bindings.envVars = [...envVarSet].sort();

  const tasks: MigrationTaskSpec[] = [];
  const manualActionItems: string[] = [];
  let taskSeq = 0;
  const nextTaskId = () => `tsk_${++taskSeq}`;

  const isClientProject =
    project.primaryFramework === "static" ||
    project.primaryFramework === "vanilla-js" ||
    project.primaryFramework === "react" ||
    project.primaryFramework === "vue";

  const isPhpProject =
    project.primaryFramework === "php-native" ||
    project.primaryFramework === "laravel";

  for (const file of project.files) {
    const fileIssues = analysis.issues.filter((i) => i.filePath === file.relativePath);
    const hasUnsupported = fileIssues.some((i) => i.classification === "unsupported");
    const lowerRel = file.relativePath.toLowerCase();
    const baseName = lowerRel.split("/").pop() ?? "";
    const isManifestOrDotfile =
      lowerRel === "package.json" ||
      lowerRel === "package-lock.json" ||
      lowerRel === "pnpm-lock.yaml" ||
      lowerRel === "composer.json" ||
      lowerRel === "composer.lock" ||
      lowerRel === "tsconfig.json" ||
      lowerRel === "artisan" ||
      baseName === ".htaccess" ||
      baseName.startsWith(".env");

    // Static assets (HTML, CSS, images, fonts, client JS in static/vanilla-js/SPA/PHP projects)
    if (
      !isManifestOrDotfile &&
      file.language !== "php" &&
      file.language !== "sql" &&
      (hasStaticExtension(file.relativePath) ||
        isPhpProject ||
        (isClientProject &&
          (file.language === "javascript" || file.language === "typescript") &&
          !file.relativePath.endsWith(".config.js") &&
          !file.relativePath.endsWith(".config.ts")))
    ) {
      bindings.staticAssets = true;
      const needsRewrite =
        file.language === "html" || file.language === "css";
      tasks.push({
        id: nextTaskId(),
        title: needsRewrite
          ? `Migrate static ${file.language.toUpperCase()} asset ${file.relativePath}`
          : `Copy static asset ${file.relativePath}`,
        sourceFile: file.relativePath,
        targetFile: toPublicTarget(file.relativePath),
        strategy: needsRewrite ? "deterministic" : "static_copy",
        description: needsRewrite
          ? "Normalize asset URLs and route links for Workers Static Assets"
          : "Copy static asset under public/ directory",
        adapterId: project.primaryFramework,
        relatedIssueIds: fileIssues.map((i) => i.id)
      });
      continue;
    }

    // SQL schema -> D1 migration file
    if (file.language === "sql") {
      tasks.push({
        id: nextTaskId(),
        title: `Convert SQL schema ${file.relativePath} to D1 migration`,
        sourceFile: file.relativePath,
        targetFile: `migrations/0001_${file.relativePath.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
        strategy: "deterministic",
        description: "Transform SQL DDL into Cloudflare D1 SQLite migration script",
        adapterId: project.primaryFramework,
        relatedIssueIds: fileIssues.map((i) => i.id)
      });
      manualActionItems.push(
        `Review generated D1 SQL migration for '${file.relativePath}' and provision D1 database via 'wrangler d1 create'.`
      );
      continue;
    }

    // PHP files
    if (file.language === "php" && file.content !== undefined) {
      const phpAst = await analyzePhpSource(file.content, file.relativePath);
      const handlerSlug = file.relativePath
        .replace(/^public\//, "")
        .replace(/\.php$/i, "")
        .replace(/[^a-zA-Z0-9/_-]/g, "_");
      const targetHandlerFile = `src/handlers/${handlerSlug}.ts`;

      if (phpAst.deterministicConvertible && !hasUnsupported) {
        tasks.push({
          id: nextTaskId(),
          title: `Deterministically convert PHP endpoint ${file.relativePath}`,
          sourceFile: file.relativePath,
          targetFile: targetHandlerFile,
          strategy: "deterministic",
          description:
            "Convert PHP AST ($_GET, $_POST, $_SERVER, header, json_encode, functions, control flow, embedded HTML) into a TypeScript Workers handler.",
          adapterId: project.primaryFramework,
          relatedIssueIds: fileIssues.map((i) => i.id)
        });
      } else if (aiRequested && fileIssues.some((i) => i.aiMigrationAvailable) && !hasUnsupported) {
        tasks.push({
          id: nextTaskId(),
          title: `AI-assisted semantic migration for ${file.relativePath}`,
          sourceFile: file.relativePath,
          targetFile: targetHandlerFile,
          strategy: "ai_semantic",
          description: `Semantic PHP-to-Workers migration (${phpAst.nonDeterministicReasons.join("; ")})`,
          adapterId: project.primaryFramework,
          relatedIssueIds: fileIssues.map((i) => i.id)
        });
      } else if (
        aiRequested &&
        hasUnsupported &&
        fileIssues.every((i) => i.classification !== "unsupported" || i.aiMigrationAvailable)
      ) {
        tasks.push({
          id: nextTaskId(),
          title: `AI-assisted semantic migration for ${file.relativePath}`,
          sourceFile: file.relativePath,
          targetFile: targetHandlerFile,
          strategy: "ai_semantic",
          description: `Semantic migration replacing local filesystem/PHP constructs with Workers bindings`,
          adapterId: project.primaryFramework,
          relatedIssueIds: fileIssues.map((i) => i.id)
        });
      } else {
        tasks.push({
          id: nextTaskId(),
          title: `Preserve ${file.relativePath} and generate manual migration stub`,
          sourceFile: file.relativePath,
          targetFile: targetHandlerFile,
          strategy: "manual_review",
          description: `Requires manual migration: ${phpAst.nonDeterministicReasons.join("; ") || "Unsupported constructs detected"}`,
          adapterId: project.primaryFramework,
          relatedIssueIds: fileIssues.map((i) => i.id)
        });
        for (const reason of phpAst.nonDeterministicReasons) {
          manualActionItems.push(`${file.relativePath}: ${reason}`);
        }
      }
      continue;
    }

    // Server-side Node.js / Express JS & TS files
    if (
      (file.language === "javascript" || file.language === "typescript") &&
      !isClientProject
    ) {
      const targetTs = `src/handlers/${file.relativePath
        .replace(/^src\//, "")
        .replace(/\.[cm]?[jt]sx?$/i, "")}.ts`;

      if (hasUnsupported) {
        const allAiCapable = fileIssues
          .filter((i) => i.classification === "unsupported")
          .every((i) => i.aiMigrationAvailable);

        if (aiRequested && allAiCapable) {
          tasks.push({
            id: nextTaskId(),
            title: `AI-assisted Node.js migration for ${file.relativePath}`,
            sourceFile: file.relativePath,
            targetFile: targetTs,
            strategy: "ai_semantic",
            description: "Refactor unsupported Node.js APIs into Cloudflare Workers bindings",
            adapterId: project.primaryFramework,
            relatedIssueIds: fileIssues.map((i) => i.id)
          });
        } else {
          tasks.push({
            id: nextTaskId(),
            title: `Flag unsupported server module ${file.relativePath} for manual review`,
            sourceFile: file.relativePath,
            targetFile: targetTs,
            strategy: "manual_review",
            description:
              "Contains unsupported Node.js OS/socket/filesystem APIs that cannot be safely auto-converted in deterministic mode",
            adapterId: project.primaryFramework,
            relatedIssueIds: fileIssues.map((i) => i.id)
          });
          for (const iss of fileIssues.filter((i) => i.classification === "unsupported")) {
            manualActionItems.push(`${file.relativePath}: ${iss.detectedFeature} — ${iss.suggestedSolution}`);
          }
        }
      } else {
        tasks.push({
          id: nextTaskId(),
          title: `Deterministically convert server module ${file.relativePath}`,
          sourceFile: file.relativePath,
          targetFile: targetTs,
          strategy: "deterministic",
          description:
            "Transform Node HTTP / Express routes and process.env references into Cloudflare Workers Fetch handler",
          adapterId: project.primaryFramework,
          relatedIssueIds: fileIssues.map((i) => i.id)
        });
      }
    }
  }

  // Always append Workers entrypoint & configuration generation tasks
  tasks.push(
    {
      id: nextTaskId(),
      title: "Generate Cloudflare Workers entrypoint and router (src/index.ts)",
      targetFile: "src/index.ts",
      strategy: "template_generate",
      description: "Assemble typed Workers fetch entrypoint dispatching routes and static assets",
      adapterId: project.primaryFramework,
      relatedIssueIds: []
    },
    {
      id: nextTaskId(),
      title: "Generate Wrangler configuration (wrangler.jsonc)",
      targetFile: "wrangler.jsonc",
      strategy: "template_generate",
      description: "Generate minimal, accurate wrangler.jsonc with only required bindings",
      adapterId: project.primaryFramework,
      relatedIssueIds: []
    },
    {
      id: nextTaskId(),
      title: "Generate Migration Report (MIGRATION_REPORT.md)",
      targetFile: "MIGRATION_REPORT.md",
      strategy: "template_generate",
      description: "Document applied transformations, required bindings, and manual action items",
      adapterId: project.primaryFramework,
      relatedIssueIds: []
    }
  );

  for (const dep of analysis.dependencies) {
    if (dep.workersCompatible === "unsupported") {
      manualActionItems.push(
        `Dependency '${dep.name}' (${dep.ecosystem}) is incompatible with Cloudflare Workers: ${dep.notes ?? "replace before deployment."}`
      );
    }
  }

  return {
    projectId: project.projectId,
    adapterId: project.primaryFramework,
    mode,
    tasks,
    bindings,
    manualActionItems: [...new Set(manualActionItems)]
  };
}
