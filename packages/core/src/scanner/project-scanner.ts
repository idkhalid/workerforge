import fs from "node:fs/promises";
import path from "node:path";
import {
  sanitizeRelativePath,
  sha256Hex,
  type DetectedDependency,
  type DetectionResult,
  type FrameworkId,
  type MigrationConfig,
  type ProjectContext,
  type ScannedFile,
  type SupportedLanguage
} from "@workerforge/shared";
import type { ExtractedRawFile } from "./zip-extractor.js";

const EXTENSION_TO_LANGUAGE: Record<string, SupportedLanguage> = {
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "css",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescript",
  ".php": "php",
  ".phtml": "php",
  ".sql": "sql",
  ".json": "json",
  ".jsonc": "json",
  ".md": "markdown",
  ".mdx": "markdown"
};

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".avif",
  ".bmp",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".mp3",
  ".mp4",
  ".webm",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib"
]);

export function detectLanguageFromPath(relativePath: string): SupportedLanguage {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".blade.php")) return "php";
  const ext = path.posix.extname(lower);
  return EXTENSION_TO_LANGUAGE[ext] ?? "other";
}

export function isBinaryBuffer(relativePath: string, data: Buffer): boolean {
  const ext = path.posix.extname(relativePath.toLowerCase());
  if (BINARY_EXTENSIONS.has(ext)) return true;
  // Check first 8 KB for null bytes
  const sampleLen = Math.min(data.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (data[i] === 0) return true;
  }
  return false;
}

const NPM_COMPAT_MAP: Record<
  string,
  {
    status: DetectedDependency["workersCompatible"];
    notes: string;
  }
> = {
  hono: { status: "compatible", notes: "First-class Cloudflare Workers web framework" },
  "itty-router": { status: "compatible", notes: "Native Fetch router compatible with Workers" },
  zod: { status: "compatible", notes: "Pure TypeScript schema validator" },
  jose: { status: "compatible", notes: "Web Crypto JWT library compatible with Workers" },
  react: { status: "compatible", notes: "Compatible as SPA static build or Workers SSR" },
  "react-dom": { status: "compatible", notes: "Compatible with SPA static assets or edge rendering" },
  vue: { status: "compatible", notes: "Compatible as Vite SPA build served via Workers Static Assets" },
  pg: {
    status: "nodejs_compat",
    notes: "Supported in Workers with nodejs_compat flag and Cloudflare Hyperdrive"
  },
  mysql2: {
    status: "nodejs_compat",
    notes: "Supported in Workers with nodejs_compat and Cloudflare Hyperdrive"
  },
  express: {
    status: "requires_replacement",
    notes: "Relies on Node http.Server; migrate routes to Workers Fetch handler or Hono"
  },
  cors: {
    status: "requires_replacement",
    notes: "Express middleware; replace with Workers CORS response headers"
  },
  "body-parser": {
    status: "requires_replacement",
    notes: "Replace with native Web Request.json() / Request.formData()"
  },
  dotenv: {
    status: "requires_replacement",
    notes: "Replace process.env dotenv files with wrangler.jsonc vars and .dev.vars secrets"
  },
  "express-session": {
    status: "requires_replacement",
    notes: "Replace in-memory/Node session store with signed cookies, KV, or Durable Objects"
  },
  multer: {
    status: "requires_replacement",
    notes: "Replace multipart disk upload middleware with Request.formData() + R2 bucket"
  },
  "fs-extra": {
    status: "unsupported",
    notes: "Local persistent filesystem writes are unsupported in Workers; use R2 or KV"
  },
  puppeteer: {
    status: "unsupported",
    notes: "Local headless Chromium binary cannot run in Workers; use Cloudflare Browser Rendering (@cloudflare/puppeteer)"
  },
  playwright: {
    status: "unsupported",
    notes: "Local browser binaries cannot run in Workers; use Cloudflare Browser Rendering"
  },
  sqlite3: {
    status: "unsupported",
    notes: "Native C++ Node addon cannot run in Workers; migrate to Cloudflare D1"
  },
  "better-sqlite3": {
    status: "unsupported",
    notes: "Native C++ SQLite addon cannot run in Workers; migrate to Cloudflare D1"
  },
  bcrypt: {
    status: "unsupported",
    notes: "Native C++ addon; replace with Web Crypto PBKDF2/scrypt or pure-JS bcryptjs"
  },
  pm2: {
    status: "unsupported",
    notes: "Process daemon manager is not applicable to serverless Cloudflare Workers"
  }
};

export function extractDependenciesFromFiles(files: ScannedFile[]): DetectedDependency[] {
  const deps: DetectedDependency[] = [];

  const pkgJsonFile = files.find((f) => f.relativePath === "package.json" && f.content);
  if (pkgJsonFile?.content) {
    try {
      const parsed = JSON.parse(pkgJsonFile.content) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const addNpm = (record: Record<string, string> | undefined, isDev: boolean) => {
        if (!record) return;
        for (const [name, version] of Object.entries(record)) {
          const known = NPM_COMPAT_MAP[name];
          deps.push({
            name,
            version: String(version),
            ecosystem: "npm",
            isDev,
            workersCompatible: known?.status ?? (isDev ? "compatible" : "unknown"),
            notes: known?.notes
          });
        }
      };
      addNpm(parsed.dependencies, false);
      addNpm(parsed.devDependencies, true);
    } catch {
      // Malformed package.json will be flagged during AST/JSON analysis
    }
  }

  const composerFile = files.find((f) => f.relativePath === "composer.json" && f.content);
  if (composerFile?.content) {
    try {
      const parsed = JSON.parse(composerFile.content) as {
        require?: Record<string, string>;
        "require-dev"?: Record<string, string>;
      };
      const addComposer = (record: Record<string, string> | undefined, isDev: boolean) => {
        if (!record) return;
        for (const [name, version] of Object.entries(record)) {
          if (name === "php") continue;
          const isExtension = name.startsWith("ext-");
          deps.push({
            name,
            version: String(version),
            ecosystem: "composer",
            isDev,
            workersCompatible: isExtension ? "requires_replacement" : "unsupported",
            notes: isExtension
              ? `PHP extension '${name}' must be mapped to Web Standard / Workers bindings`
              : `Composer package '${name}' requires JavaScript/Workers equivalent or refactoring`
          });
        }
      };
      addComposer(parsed.require, false);
      addComposer(parsed["require-dev"], true);
    } catch {
      // Malformed composer.json handled in analyzer
    }
  }

  return deps;
}

export function detectProjectFrameworks(
  files: ScannedFile[],
  dependencies: DetectedDependency[]
): {
  primaryFramework: FrameworkId;
  detectedFrameworks: DetectionResult[];
  entrypoints: string[];
} {
  const pathSet = new Set(files.map((f) => f.relativePath));
  const npmNames = new Set(
    dependencies.filter((d) => d.ecosystem === "npm").map((d) => d.name)
  );
  const composerNames = new Set(
    dependencies.filter((d) => d.ecosystem === "composer").map((d) => d.name)
  );

  const results: DetectionResult[] = [];

  // Laravel (P3)
  const laravelEvidence: string[] = [];
  if (pathSet.has("artisan")) laravelEvidence.push("Found Laravel 'artisan' CLI entrypoint");
  if (composerNames.has("laravel/framework"))
    laravelEvidence.push("composer.json requires 'laravel/framework'");
  if ([...pathSet].some((p) => p.startsWith("routes/web.php") || p.endsWith(".blade.php"))) {
    laravelEvidence.push("Found Laravel routes or Blade templates");
  }
  if (laravelEvidence.length > 0) {
    results.push({
      adapterId: "laravel",
      adapterName: "Laravel (PHP Framework)",
      detected: true,
      confidence: laravelEvidence.length >= 2 ? "high" : "medium",
      priority: "P3",
      evidence: laravelEvidence
    });
  }

  // Next.js (P3)
  const nextEvidence: string[] = [];
  if (npmNames.has("next")) nextEvidence.push("package.json depends on 'next'");
  if (
    pathSet.has("next.config.js") ||
    pathSet.has("next.config.mjs") ||
    pathSet.has("next.config.ts")
  ) {
    nextEvidence.push("Found Next.js configuration file");
  }
  if (nextEvidence.length > 0) {
    results.push({
      adapterId: "nextjs",
      adapterName: "Next.js",
      detected: true,
      confidence: "high",
      priority: "P3",
      evidence: nextEvidence
    });
  }

  // Express.js (P2)
  const expressEvidence: string[] = [];
  if (npmNames.has("express")) expressEvidence.push("package.json depends on 'express'");
  for (const f of files) {
    if (
      (f.language === "javascript" || f.language === "typescript") &&
      f.content &&
      (/(?:from\s+['"]express['"]|require\(\s*['"]express['"]\s*\))/.test(f.content))
    ) {
      expressEvidence.push(`Express import detected in ${f.relativePath}`);
      break;
    }
  }
  if (expressEvidence.length > 0) {
    results.push({
      adapterId: "express",
      adapterName: "Express.js",
      detected: true,
      confidence: "high",
      priority: "P2",
      evidence: expressEvidence
    });
  }

  // React (P2)
  const reactEvidence: string[] = [];
  if (npmNames.has("react") && !npmNames.has("next")) {
    reactEvidence.push("package.json depends on 'react'");
  }
  if ([...pathSet].some((p) => p.endsWith(".jsx") || p.endsWith(".tsx")) && !npmNames.has("next")) {
    reactEvidence.push("Found JSX/TSX component files");
  }
  if (reactEvidence.length > 0) {
    results.push({
      adapterId: "react",
      adapterName: "React SPA",
      detected: true,
      confidence: npmNames.has("react") ? "high" : "medium",
      priority: "P2",
      evidence: reactEvidence
    });
  }

  // Vue (P2)
  const vueEvidence: string[] = [];
  if (npmNames.has("vue")) vueEvidence.push("package.json depends on 'vue'");
  if ([...pathSet].some((p) => p.endsWith(".vue"))) {
    vueEvidence.push("Found .vue Single-File Components");
  }
  if (vueEvidence.length > 0) {
    results.push({
      adapterId: "vue",
      adapterName: "Vue SPA",
      detected: true,
      confidence: "high",
      priority: "P2",
      evidence: vueEvidence
    });
  }

  // PHP Native (P1)
  const phpFiles = files.filter((f) => f.language === "php");
  if (phpFiles.length > 0 && laravelEvidence.length === 0) {
    results.push({
      adapterId: "php-native",
      adapterName: "PHP Native",
      detected: true,
      confidence: "high",
      priority: "P1",
      evidence: [`Detected ${phpFiles.length} PHP source file(s)`]
    });
  }

  // Basic Node.js (P1)
  const nodeEvidence: string[] = [];
  const hasFrontendHtml = files.some(
    (f) => f.relativePath === "index.html" || f.relativePath === "public/index.html"
  );
  if (pathSet.has("package.json") && expressEvidence.length === 0 && reactEvidence.length === 0 && vueEvidence.length === 0 && nextEvidence.length === 0) {
    nodeEvidence.push("Found package.json in non-SPA JavaScript/TypeScript project");
  }
  for (const f of files) {
    if (
      (f.language === "javascript" || f.language === "typescript") &&
      f.content &&
      (/(?:node:(?:http|fs|path|crypto|net|child_process)|require\(\s*['"](?:http|fs|path|net|child_process|url)['"]\s*\)|http\.createServer|process\.env)/.test(
        f.content
      ))
    ) {
      nodeEvidence.push(`Node.js runtime API usage in ${f.relativePath}`);
      break;
    }
  }
  if (nodeEvidence.length > 0 && expressEvidence.length === 0 && reactEvidence.length === 0 && vueEvidence.length === 0 && nextEvidence.length === 0 && !hasFrontendHtml) {
    results.push({
      adapterId: "node",
      adapterName: "Node.js Backend",
      detected: true,
      confidence: "high",
      priority: "P1",
      evidence: nodeEvidence
    });
  } else if (
    nodeEvidence.some((e) => e.startsWith("Node.js runtime API")) &&
    expressEvidence.length === 0 &&
    reactEvidence.length === 0 &&
    vueEvidence.length === 0
  ) {
    results.push({
      adapterId: "node",
      adapterName: "Node.js Backend",
      detected: true,
      confidence: "high",
      priority: "P1",
      evidence: nodeEvidence
    });
  }

  // Vanilla JS (P0)
  const jsTsFiles = files.filter(
    (f) => f.language === "javascript" || f.language === "typescript"
  );
  const htmlFiles = files.filter((f) => f.language === "html");
  if (
    htmlFiles.length > 0 &&
    jsTsFiles.length > 0 &&
    reactEvidence.length === 0 &&
    vueEvidence.length === 0 &&
    nextEvidence.length === 0 &&
    phpFiles.length === 0 &&
    results.every((r) => r.adapterId !== "node" && r.adapterId !== "express")
  ) {
    results.push({
      adapterId: "vanilla-js",
      adapterName: "Vanilla JavaScript + HTML/CSS",
      detected: true,
      confidence: "high",
      priority: "P0",
      evidence: [
        `Detected ${htmlFiles.length} HTML file(s) and ${jsTsFiles.length} JS/TS file(s)`
      ]
    });
  }

  // Static HTML/CSS (P0)
  if (
    htmlFiles.length > 0 &&
    jsTsFiles.length === 0 &&
    phpFiles.length === 0
  ) {
    results.push({
      adapterId: "static",
      adapterName: "Static HTML & CSS",
      detected: true,
      confidence: "high",
      priority: "P0",
      evidence: [`Detected ${htmlFiles.length} static HTML file(s) with no server runtime`]
    });
  }

  // Determine entrypoints
  const entrypoints: string[] = [];
  const candidateEntrypoints = [
    "index.html",
    "public/index.html",
    "index.php",
    "public/index.php",
    "src/index.ts",
    "src/index.tsx",
    "src/main.ts",
    "src/main.tsx",
    "src/index.js",
    "server.ts",
    "server.js",
    "app.ts",
    "app.js",
    "index.ts",
    "index.js"
  ];
  for (const candidate of candidateEntrypoints) {
    if (pathSet.has(candidate)) {
      entrypoints.push(candidate);
    }
  }
  if (pkgJsonFileMain(files)) {
    const pkgMain = pkgJsonFileMain(files)!;
    if (pathSet.has(pkgMain) && !entrypoints.includes(pkgMain)) {
      entrypoints.unshift(pkgMain);
    }
  }

  const primaryFramework: FrameworkId = results[0]?.adapterId ?? "unknown";

  return {
    primaryFramework,
    detectedFrameworks: results,
    entrypoints
  };
}

function pkgJsonFileMain(files: ScannedFile[]): string | null {
  const pkg = files.find((f) => f.relativePath === "package.json" && f.content);
  if (!pkg?.content) return null;
  try {
    const parsed = JSON.parse(pkg.content) as { main?: string };
    if (typeof parsed.main === "string" && parsed.main.trim()) {
      return sanitizeRelativePath(parsed.main);
    }
  } catch {
    return null;
  }
  return null;
}

export function scanExtractedFiles(params: {
  projectId: string;
  projectName: string;
  rawFiles: ExtractedRawFile[];
  config?: MigrationConfig;
}): ProjectContext {
  const languages: Record<SupportedLanguage, number> = {
    html: 0,
    css: 0,
    javascript: 0,
    typescript: 0,
    php: 0,
    sql: 0,
    json: 0,
    markdown: 0,
    other: 0
  };

  const scannedFiles: ScannedFile[] = params.rawFiles.map((entry) => {
    const cleanPath = sanitizeRelativePath(entry.relativePath);
    const binary = isBinaryBuffer(cleanPath, entry.data);
    const language = binary ? "other" : detectLanguageFromPath(cleanPath);
    languages[language] = (languages[language] ?? 0) + 1;

    return {
      relativePath: cleanPath,
      sizeBytes: entry.data.byteLength,
      sha256: sha256Hex(entry.data),
      language,
      isBinary: binary,
      content: binary ? undefined : entry.data.toString("utf8"),
      binaryBase64: binary ? entry.data.toString("base64") : undefined
    };
  });

  const dependencies = extractDependenciesFromFiles(scannedFiles);
  const { primaryFramework, detectedFrameworks, entrypoints } =
    detectProjectFrameworks(scannedFiles, dependencies);

  return {
    projectId: params.projectId,
    projectName: params.projectName,
    files: scannedFiles,
    languages,
    primaryFramework,
    detectedFrameworks,
    dependencies,
    entrypoints,
    config: params.config ?? { mode: "deterministic" }
  };
}

/**
 * Helper to scan a local directory on disk (used for fixture testing and CLI workflows).
 */
export async function scanDirectory(params: {
  projectId: string;
  projectName: string;
  dirPath: string;
  config?: MigrationConfig;
}): Promise<ProjectContext> {
  const rootDir = path.resolve(params.dirPath);
  const rawFiles: ExtractedRawFile[] = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name === "vendor" ||
        entry.name === ".wrangler"
      ) {
        continue;
      }
      const abs = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
        const data = await fs.readFile(abs);
        rawFiles.push({
          relativePath: sanitizeRelativePath(rel),
          data
        });
      }
    }
  }

  await walk(rootDir);
  rawFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const context = scanExtractedFiles({
    projectId: params.projectId,
    projectName: params.projectName,
    rawFiles,
    config: params.config
  });
  context.rootDir = rootDir;
  return context;
}
