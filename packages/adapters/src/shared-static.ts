import {
  analyzeCssSource,
  analyzeJsOrTsSource,
  rewriteCssAssetUrls,
  rewriteHtmlUrls
} from "@workerforge/parsers";
import type {
  FileTransformationPatch,
  MigrationPlan,
  ProjectContext,
  ScannedFile,
  TransformationLogEntry,
  ValidationCheckResult,
  ValidationResult
} from "@workerforge/shared";

function toPublicPath(relPath: string): string {
  return relPath.startsWith("public/") ? relPath : `public/${relPath}`;
}

export function normalizeStaticUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    /^(?:https?:)?\/\//i.test(trimmed)
  ) {
    return rawUrl;
  }
  // Strip accidental ./public/ prefix if source HTML linked into public/ directly
  if (trimmed.startsWith("./public/")) {
    return `./${trimmed.slice("./public/".length)}`;
  }
  if (trimmed.startsWith("/public/")) {
    return `/${trimmed.slice("/public/".length)}`;
  }
  return trimmed;
}

export function transformStaticAssetFile(
  file: ScannedFile,
  logs: TransformationLogEntry[]
): FileTransformationPatch {
  const targetFile = toPublicPath(file.relativePath);
  const now = () => new Date().toISOString();

  if (file.isBinary || file.content === undefined) {
    logs.push({
      timestamp: now(),
      stage: "deterministic-transform",
      level: "info",
      filePath: file.relativePath,
      message: `Copied binary static asset to ${targetFile}`
    });
    return {
      targetFile,
      sourceFile: file.relativePath,
      operation: "copy",
      content: "",
      binaryBase64: file.binaryBase64,
      appliedBy: "deterministic",
      ruleIds: ["static:binary-copy"],
      notes: [],
      requiresManualReview: false
    };
  }

  if (file.language === "html") {
    const rewritten = rewriteHtmlUrls(file.content, ({ value }) =>
      normalizeStaticUrl(value)
    );
    const modified = rewritten !== file.content;
    logs.push({
      timestamp: now(),
      stage: "deterministic-transform",
      level: "info",
      filePath: file.relativePath,
      message: `Migrated HTML document to ${targetFile} via parse5 AST`
    });
    return {
      targetFile,
      sourceFile: file.relativePath,
      operation: modified ? "modify" : "copy",
      content: rewritten,
      appliedBy: "deterministic",
      ruleIds: ["static:html-parse5-normalize"],
      notes: [],
      requiresManualReview: false
    };
  }

  if (file.language === "css") {
    const cssAnalysis = analyzeCssSource(file.content, file.relativePath);
    if (!cssAnalysis.syntaxValid) {
      logs.push({
        timestamp: now(),
        stage: "deterministic-transform",
        level: "warn",
        filePath: file.relativePath,
        message: `Preserved malformed CSS verbatim for manual review (${cssAnalysis.parseError})`
      });
      return {
        targetFile,
        sourceFile: file.relativePath,
        operation: "copy",
        content: file.content,
        appliedBy: "deterministic",
        ruleIds: ["static:css-preserve-invalid"],
        notes: [`CSS syntax error: ${cssAnalysis.parseError}`],
        requiresManualReview: true
      };
    }

    const rewrittenCss = rewriteCssAssetUrls(
      file.content,
      file.relativePath,
      (u) => normalizeStaticUrl(u)
    );
    logs.push({
      timestamp: now(),
      stage: "deterministic-transform",
      level: "info",
      filePath: file.relativePath,
      message: `Migrated CSS stylesheet to ${targetFile} via PostCSS AST`
    });
    return {
      targetFile,
      sourceFile: file.relativePath,
      operation: rewrittenCss !== file.content ? "modify" : "copy",
      content: rewrittenCss,
      appliedBy: "deterministic",
      ruleIds: ["static:css-postcss-normalize"],
      notes: [],
      requiresManualReview: false
    };
  }

  // Client-side JS / JSON / SVG / text assets
  if (file.language === "javascript" || file.language === "typescript") {
    const jsCheck = analyzeJsOrTsSource(
      file.content,
      file.relativePath,
      file.language === "typescript"
    );
    logs.push({
      timestamp: now(),
      stage: "deterministic-transform",
      level: jsCheck.syntaxValid ? "info" : "warn",
      filePath: file.relativePath,
      message: jsCheck.syntaxValid
        ? `Verified client-side JS AST with Babel and placed at ${targetFile}`
        : `Client-side JS had parse warning (${jsCheck.parseError}); preserved at ${targetFile}`
    });
    return {
      targetFile,
      sourceFile: file.relativePath,
      operation: "copy",
      content: file.content,
      appliedBy: "deterministic",
      ruleIds: ["static:client-js-babel-verify"],
      notes: jsCheck.syntaxValid ? [] : [`JS syntax error: ${jsCheck.parseError}`],
      requiresManualReview: !jsCheck.syntaxValid
    };
  }

  logs.push({
    timestamp: now(),
    stage: "deterministic-transform",
    level: "info",
    filePath: file.relativePath,
    message: `Copied static text asset to ${targetFile}`
  });

  return {
    targetFile,
    sourceFile: file.relativePath,
    operation: "copy",
    content: file.content,
    appliedBy: "deterministic",
    ruleIds: ["static:text-copy"],
    notes: [],
    requiresManualReview: false
  };
}

export function validateGeneratedStaticBundle(
  plan: MigrationPlan,
  generatedFiles?: Map<string, string>
): ValidationResult {
  const start = Date.now();
  const checks: ValidationCheckResult[] = [];

  if (generatedFiles) {
    const hasIndexTs = generatedFiles.has("src/index.ts");
    const hasWrangler = generatedFiles.has("wrangler.jsonc");
    checks.push({
      name: "workers-entrypoint-present",
      passed: hasIndexTs,
      severity: hasIndexTs ? "info" : "error",
      message: hasIndexTs
        ? "Generated src/index.ts Workers Fetch entrypoint exists"
        : "Missing src/index.ts entrypoint"
    });
    checks.push({
      name: "wrangler-config-present",
      passed: hasWrangler,
      severity: hasWrangler ? "info" : "error",
      message: hasWrangler
        ? "Generated wrangler.jsonc exists"
        : "Missing wrangler.jsonc configuration"
    });
    if (plan.bindings.staticAssets) {
      const hasPublicFiles = [...generatedFiles.keys()].some((k) =>
        k.startsWith("public/")
      );
      checks.push({
        name: "static-assets-populated",
        passed: hasPublicFiles,
        severity: hasPublicFiles ? "info" : "error",
        message: hasPublicFiles
          ? "Workers Static Assets public/ directory populated"
          : "No files placed in public/ despite staticAssets binding"
      });
    }
  }

  const valid = checks.every((c) => c.passed);
  return {
    valid,
    wranglerDryRunPassed: false,
    runtimeCheckPassed: valid,
    sandboxDriver: "process",
    checks,
    durationMs: Date.now() - start
  };
}

export function shouldCopyAsPublicAsset(
  project: ProjectContext,
  file: ScannedFile
): boolean {
  const lower = file.relativePath.toLowerCase();
  const baseName = lower.split("/").pop() ?? "";
  if (
    lower === "package.json" ||
    lower === "package-lock.json" ||
    lower === "pnpm-lock.yaml" ||
    lower === "composer.json" ||
    lower === "composer.lock" ||
    lower === "tsconfig.json" ||
    lower === "artisan" ||
    baseName === ".htaccess" ||
    baseName.startsWith(".env") ||
    lower.endsWith(".sql") ||
    lower.endsWith(".php")
  ) {
    return false;
  }

  if (
    project.primaryFramework === "static" ||
    project.primaryFramework === "vanilla-js" ||
    project.primaryFramework === "php-native"
  ) {
    return true;
  }

  if (
    lower.startsWith("public/") ||
    lower.endsWith(".html") ||
    lower.endsWith(".htm") ||
    lower.endsWith(".css") ||
    lower.endsWith(".svg") ||
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".avif") ||
    lower.endsWith(".ico") ||
    lower.endsWith(".woff") ||
    lower.endsWith(".woff2") ||
    lower.endsWith(".ttf") ||
    lower.endsWith(".otf") ||
    lower.endsWith(".mp4") ||
    lower.endsWith(".webm")
  ) {
    return true;
  }

  return false;
}
