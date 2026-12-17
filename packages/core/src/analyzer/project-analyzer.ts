import {
  analyzeCssSource,
  analyzeHtmlSource,
  analyzeJsOrTsSource,
  analyzePhpSource,
  analyzeSqlSource,
  type PhpAstAnalysis
} from "@workerforge/parsers";
import type {
  AnalysisResult,
  CompatibilityIssue,
  DatabaseMappingSuggestion,
  DetectedRoute,
  ProjectContext,
  StorageMappingSuggestion
} from "@workerforge/shared";

const NODEJS_COMPAT_MODULES = new Set([
  "assert",
  "buffer",
  "crypto",
  "diagnostics_channel",
  "dns",
  "events",
  "path",
  "process",
  "querystring",
  "stream",
  "string_decoder",
  "timers",
  "url",
  "util",
  "zlib"
]);

const UNSUPPORTED_NODE_MODULES: Record<
  string,
  {
    explanation: string;
    solution: string;
    aiAvailable: boolean;
    severity: CompatibilityIssue["severity"];
  }
> = {
  child_process: {
    explanation: "Cloudflare Workers isolates cannot spawn OS subprocesses or shell commands.",
    solution: "Offload subprocess workloads to Cloudflare Containers or an external HTTP microservice.",
    aiAvailable: false,
    severity: "critical"
  },
  cluster: {
    explanation: "Cloudflare Workers scales automatically across global isolates without Node cluster forks.",
    solution: "Remove cluster management and export a standard Workers fetch handler.",
    aiAvailable: true,
    severity: "error"
  },
  worker_threads: {
    explanation: "Node worker_threads are not supported inside a Cloudflare Workers isolate.",
    solution: "Use Cloudflare Queues, Workflows, or Service Bindings for parallel execution.",
    aiAvailable: false,
    severity: "error"
  },
  dgram: {
    explanation: "Raw UDP sockets (dgram) are not supported in standard Cloudflare Workers.",
    solution: "Migrate protocol to HTTP/WebSockets or Cloudflare Spectrum.",
    aiAvailable: false,
    severity: "critical"
  },
  net: {
    explanation: "Inbound TCP servers (net.createServer) cannot bind ports inside Cloudflare Workers.",
    solution: "Expose HTTP/WebSocket handlers via Workers fetch, or use cloudflare:sockets connect() for outbound TCP.",
    aiAvailable: false,
    severity: "critical"
  },
  tls: {
    explanation: "Raw TLS server sockets cannot listen inside Cloudflare Workers (Cloudflare terminates TLS at the edge).",
    solution: "Use standard HTTPS Workers fetch handlers or outbound cloudflare:sockets with secureTransport.",
    aiAvailable: false,
    severity: "error"
  },
  fs: {
    explanation: "Persistent local filesystem read/write operations are not available on the Cloudflare Workers edge.",
    solution: "Store uploaded/mutable objects in Cloudflare R2, key-value data in KV, or bundle read-only static files via Workers Static Assets.",
    aiAvailable: true,
    severity: "error"
  },
  "fs/promises": {
    explanation: "Persistent local filesystem operations (fs/promises) are not available in Cloudflare Workers.",
    solution: "Migrate file persistence to Cloudflare R2 buckets or Workers KV.",
    aiAvailable: true,
    severity: "error"
  }
};

function stripNodePrefix(specifier: string): string {
  return specifier.startsWith("node:") ? specifier.slice(5) : specifier;
}

export function phpFileToRoutePath(relativePath: string): string {
  let normalized = relativePath.replace(/^public\//, "");
  if (!normalized.startsWith("/")) {
    normalized = `/${normalized}`;
  }
  if (normalized === "/index.php") {
    return "/";
  }
  if (normalized.endsWith("/index.php")) {
    return normalized.slice(0, -"/index.php".length) || "/";
  }
  return normalized.replace(/\.php$/i, "");
}

export async function analyzeProject(project: ProjectContext): Promise<AnalysisResult> {
  const issues: CompatibilityIssue[] = [];
  const routes: DetectedRoute[] = [];
  let issueSeq = 0;
  const nextIssueId = () => `iss_${++issueSeq}`;

  const isClientProject =
    project.primaryFramework === "static" ||
    project.primaryFramework === "vanilla-js" ||
    project.primaryFramework === "react" ||
    project.primaryFramework === "vue" ||
    project.primaryFramework === "php-native" ||
    project.primaryFramework === "laravel";

  const detectedMysqlFiles: string[] = [];
  const detectedPostgresFiles: string[] = [];
  const detectedSqlTables = new Set<string>();
  const detectedSqlFiles: string[] = [];
  const sqlDialectNotes: string[] = [];
  const d1SqlChunks: string[] = [];

  const fsLocations: StorageMappingSuggestion["detectedLocations"] = [];
  const uploadLocations: StorageMappingSuggestion["detectedLocations"] = [];
  const sessionLocations: StorageMappingSuggestion["detectedLocations"] = [];

  const phpAnalyses = new Map<string, PhpAstAnalysis>();

  // 1. Dependency Compatibility Analysis
  for (const dep of project.dependencies) {
    const depFile = dep.ecosystem === "npm" ? "package.json" : "composer.json";
    if (dep.workersCompatible === "unsupported") {
      issues.push({
        id: nextIssueId(),
        filePath: depFile,
        detectedFeature: `${dep.ecosystem} dependency: ${dep.name}@${dep.version}`,
        classification: "unsupported",
        severity: "error",
        category: "dependency",
        explanation:
          dep.notes ??
          `Dependency '${dep.name}' relies on native binaries or server runtimes unavailable in Cloudflare Workers.`,
        suggestedSolution:
          dep.notes ?? `Replace '${dep.name}' with a Web Standard or Workers-native binding equivalent.`,
        deterministicMigrationAvailable: false,
        aiMigrationAvailable: dep.ecosystem === "composer"
      });
    } else if (dep.workersCompatible === "requires_replacement") {
      const canDeterministicallyReplace =
        dep.name === "express" || dep.name === "dotenv" || dep.name === "cors" || dep.name === "body-parser";
      issues.push({
        id: nextIssueId(),
        filePath: depFile,
        detectedFeature: `${dep.ecosystem} dependency: ${dep.name}@${dep.version}`,
        classification: "requires_migration",
        severity: "warning",
        category: "dependency",
        explanation:
          dep.notes ?? `Dependency '${dep.name}' requires adaptation for Cloudflare Workers.`,
        suggestedSolution:
          dep.notes ?? `Migrate '${dep.name}' usage to Cloudflare Workers APIs.`,
        deterministicMigrationAvailable: canDeterministicallyReplace,
        aiMigrationAvailable: true
      });
    } else if (dep.workersCompatible === "nodejs_compat") {
      issues.push({
        id: nextIssueId(),
        filePath: depFile,
        detectedFeature: `${dep.ecosystem} dependency: ${dep.name}`,
        classification: "requires_migration",
        severity: "info",
        category: "dependency",
        explanation:
          dep.notes ?? `Dependency '${dep.name}' requires nodejs_compat in wrangler.jsonc.`,
        suggestedSolution:
          "Enable compatibility_flags: [\"nodejs_compat\"] in wrangler.jsonc and bind Hyperdrive if connecting to external SQL.",
        deterministicMigrationAvailable: true,
        aiMigrationAvailable: true
      });
      if (dep.name === "pg") detectedPostgresFiles.push(depFile);
      if (dep.name === "mysql2") detectedMysqlFiles.push(depFile);
    } else if (dep.workersCompatible === "compatible" && !dep.isDev) {
      issues.push({
        id: nextIssueId(),
        filePath: depFile,
        detectedFeature: `${dep.ecosystem} dependency: ${dep.name}`,
        classification: "compatible",
        severity: "info",
        category: "dependency",
        explanation: dep.notes ?? `Dependency '${dep.name}' is compatible with Cloudflare Workers.`,
        suggestedSolution: "No dependency replacement needed.",
        deterministicMigrationAvailable: true,
        aiMigrationAvailable: false
      });
    }
  }

  // 2. Per-File AST Analysis
  for (const file of project.files) {
    if (file.isBinary || file.content === undefined) continue;

    if (file.language === "html") {
      const htmlAst = analyzeHtmlSource(file.content, file.relativePath);
      const routePath =
        file.relativePath === "index.html" || file.relativePath === "public/index.html"
          ? "/"
          : `/${file.relativePath.replace(/^public\//, "")}`;

      routes.push({
        method: "GET",
        path: routePath,
        sourceFile: file.relativePath,
        handlerDescription: "Workers Static Assets HTML document",
        isStatic: true
      });

      if (htmlAst.phpTargetLinks.length > 0) {
        for (const phpRef of htmlAst.phpTargetLinks) {
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: phpRef.line,
            detectedFeature: `HTML ${phpRef.tag}[${phpRef.attr}] referencing PHP script (${phpRef.url})`,
            classification: "requires_migration",
            severity: "warning",
            category: "routing",
            explanation: "Static HTML references a .php endpoint that must be handled by the Worker router.",
            suggestedSolution: "Route the endpoint through the generated Cloudflare Workers request router.",
            deterministicMigrationAvailable: true,
            aiMigrationAvailable: true
          });
        }
      } else {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: "Static HTML5 document",
          classification: "compatible",
          severity: "info",
          category: "runtime",
          explanation: "HTML document can be served directly from Cloudflare Workers Static Assets.",
          suggestedSolution: "Place under public/ and configure assets.directory in wrangler.jsonc.",
          deterministicMigrationAvailable: true,
          aiMigrationAvailable: false
        });
      }
    } else if (file.language === "css") {
      const cssAst = analyzeCssSource(file.content, file.relativePath);
      if (!cssAst.syntaxValid) {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: "Malformed CSS stylesheet",
          classification: "unsupported",
          severity: "error",
          category: "syntax",
          explanation: `PostCSS failed to parse stylesheet: ${cssAst.parseError ?? "syntax error"}`,
          suggestedSolution: "Fix CSS syntax errors before deploying static assets.",
          deterministicMigrationAvailable: false,
          aiMigrationAvailable: true
        });
      } else {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: `CSS stylesheet (${cssAst.urlReferences.length} asset url reference(s))`,
          classification: "compatible",
          severity: "info",
          category: "runtime",
          explanation: "Stylesheet and relative asset URLs are compatible with Workers Static Assets.",
          suggestedSolution: "Preserve relative asset structure under public/.",
          deterministicMigrationAvailable: true,
          aiMigrationAvailable: false
        });
      }
    } else if (file.language === "javascript" || file.language === "typescript") {
      const jsAst = analyzeJsOrTsSource(
        file.content,
        file.relativePath,
        file.language === "typescript"
      );

      if (!jsAst.syntaxValid) {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: "JavaScript/TypeScript syntax error",
          classification: "unsupported",
          severity: "error",
          category: "syntax",
          explanation: `Babel AST parser reported syntax error: ${jsAst.parseError}`,
          suggestedSolution: "Fix syntax error in source file.",
          deterministicMigrationAvailable: false,
          aiMigrationAvailable: false
        });
        continue;
      }

      for (const route of jsAst.detectedRoutes) {
        routes.push({
          method: route.method,
          path: route.path,
          sourceFile: file.relativePath,
          handlerDescription: `${route.framework} route handler (line ${route.line})`,
          isStatic: false
        });
      }

      let fileHadIssues = false;

      for (const imp of jsAst.imports) {
        const cleanMod = stripNodePrefix(imp.source);
        const unsupportedInfo = UNSUPPORTED_NODE_MODULES[cleanMod];
        if (unsupportedInfo) {
          fileHadIssues = true;
          if (cleanMod === "fs" || cleanMod === "fs/promises") {
            fsLocations.push({
              filePath: file.relativePath,
              line: imp.line,
              construct: `import '${imp.source}'`
            });
          }
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: imp.line,
            column: imp.column,
            detectedFeature: `Node.js module '${imp.source}'`,
            classification: "unsupported",
            severity: unsupportedInfo.severity,
            category: cleanMod.startsWith("fs") ? "filesystem" : "runtime",
            explanation: unsupportedInfo.explanation,
            suggestedSolution: unsupportedInfo.solution,
            deterministicMigrationAvailable: false,
            aiMigrationAvailable: unsupportedInfo.aiAvailable
          });
        } else if (cleanMod === "http" || cleanMod === "https" || cleanMod === "express") {
          fileHadIssues = true;
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: imp.line,
            column: imp.column,
            detectedFeature: `Server HTTP runtime '${imp.source}'`,
            classification: "requires_migration",
            severity: "warning",
            category: "routing",
            explanation: `Cloudflare Workers uses the Fetch event model rather than persistent '${imp.source}' port listeners.`,
            suggestedSolution:
              "Transform HTTP/Express route handlers into a Workers fetch(request, env, ctx) router.",
            deterministicMigrationAvailable: true,
            aiMigrationAvailable: true
          });
        } else if (NODEJS_COMPAT_MODULES.has(cleanMod)) {
          fileHadIssues = true;
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: imp.line,
            column: imp.column,
            detectedFeature: `Node built-in '${imp.source}'`,
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation: `Module '${imp.source}' is supported on Cloudflare Workers when nodejs_compat is enabled.`,
            suggestedSolution:
              "Enable compatibility_flags: [\"nodejs_compat\"] in wrangler.jsonc and prefer node: specifier prefix.",
            deterministicMigrationAvailable: true,
            aiMigrationAvailable: true
          });
        }
      }

      for (const glob of jsAst.globalsUsed) {
        if (glob.name === "eval" || glob.name === "new Function") {
          fileHadIssues = true;
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: glob.line,
            column: glob.column,
            detectedFeature: `Dynamic code evaluation (${glob.name})`,
            classification: "unsupported",
            severity: "error",
            category: "runtime",
            explanation:
              "Cloudflare Workers disallows eval() and new Function() at runtime for isolate security.",
            suggestedSolution: "Refactor dynamic code evaluation into static dispatch tables or parsers.",
            deterministicMigrationAvailable: false,
            aiMigrationAvailable: true
          });
        } else if (glob.name === "process.env") {
          fileHadIssues = true;
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: glob.line,
            column: glob.column,
            detectedFeature: `process.env.${glob.detail ?? "*"}`,
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation:
              "Environment variables in Workers are passed via the fetch(request, env) parameter (or process.env under nodejs_compat).",
            suggestedSolution: `Declare '${glob.detail ?? "VAR"}' in wrangler.jsonc vars or .dev.vars and read from env.${glob.detail ?? "VAR"}.`,
            deterministicMigrationAvailable: true,
            aiMigrationAvailable: true
          });
        } else if (glob.name === "__dirname" || glob.name === "__filename") {
          fileHadIssues = true;
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: glob.line,
            column: glob.column,
            detectedFeature: `Node filesystem path global (${glob.name})`,
            classification: "unsupported",
            severity: "warning",
            category: "filesystem",
            explanation: `${glob.name} refers to a host filesystem directory which does not exist in bundled Workers scripts.`,
            suggestedSolution: "Serve static files via env.ASSETS.fetch(request) or import bundled modules directly.",
            deterministicMigrationAvailable: false,
            aiMigrationAvailable: true
          });
        } else if (
          ["window", "document", "localStorage", "sessionStorage"].includes(glob.name) &&
          !isClientProject
        ) {
          fileHadIssues = true;
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: glob.line,
            column: glob.column,
            detectedFeature: `Browser DOM global (${glob.name}) in server project`,
            classification: "unsupported",
            severity: "warning",
            category: "runtime",
            explanation: `DOM API '${glob.name}' is only available in browser scripts, not inside the Workers server isolate.`,
            suggestedSolution: "Ensure browser scripts are placed in public/ rather than imported by src/index.ts.",
            deterministicMigrationAvailable: false,
            aiMigrationAvailable: false
          });
        }
      }

      if (!fileHadIssues) {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: isClientProject
            ? "Client-side JavaScript module"
            : "Workers-compatible JavaScript/TypeScript module",
          classification: "compatible",
          severity: "info",
          category: "runtime",
          explanation: isClientProject
            ? "Client-side ES module uses standard browser APIs and can be served via Workers Static Assets."
            : "Module uses standard ECMAScript/Fetch constructs compatible with Cloudflare Workers.",
          suggestedSolution: isClientProject
            ? "Serve under public/ via Workers Static Assets."
            : "Bundle directly into Worker entrypoint.",
          deterministicMigrationAvailable: true,
          aiMigrationAvailable: false
        });
      }
    } else if (file.language === "php") {
      const phpAst = await analyzePhpSource(file.content, file.relativePath);
      phpAnalyses.set(file.relativePath, phpAst);

      const routePath = phpFileToRoutePath(file.relativePath);
      routes.push({
        method: "ANY",
        path: routePath,
        sourceFile: file.relativePath,
        handlerDescription: phpAst.deterministicConvertible
          ? "Deterministic PHP-to-Workers Fetch handler"
          : "PHP endpoint requiring context-dependent migration",
        isStatic: false
      });

      // Deterministic superglobal mappings ($_GET, $_POST, $_SERVER)
      for (const sg of phpAst.superglobals) {
        if (sg.superglobal === "$_GET" || sg.superglobal === "$_POST" || sg.superglobal === "$_SERVER") {
          const targetDesc =
            sg.superglobal === "$_GET"
              ? "new URL(request.url).searchParams"
              : sg.superglobal === "$_POST"
                ? "await request.formData() / request.json()"
                : "request.method & request.headers";
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: sg.line,
            column: sg.column,
            detectedFeature: `PHP superglobal ${sg.superglobal}${sg.key ? `['${sg.key}']` : ""}`,
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation: `PHP superglobal ${sg.superglobal} must be read from the incoming Web Standard Request object.`,
            suggestedSolution: `Map ${sg.superglobal} to ${targetDesc}.`,
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        }
      }

      // Inspect constructs (header, json_encode, PDO, mysqli, session, file_upload, filesystem, exec)
      for (const c of phpAst.constructs) {
        if (c.kind === "header" || c.kind === "json_encode" || c.kind === "json_decode") {
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP response helper ${c.identifier}()`,
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation: `PHP ${c.identifier}() maps cleanly to Web Standard Response headers / JSON methods.`,
            suggestedSolution:
              c.kind === "header"
                ? "Map header() calls to new Headers() on the Workers Response."
                : "Map json_encode/json_decode to JSON.stringify/JSON.parse.",
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "pdo" || c.kind === "mysqli" || c.kind === "pg" || c.kind === "sqlite") {
          if (c.detail === "postgresql") detectedPostgresFiles.push(file.relativePath);
          else detectedMysqlFiles.push(file.relativePath);

          const autoPdoD1 = c.kind === "pdo" && c.detail !== "postgresql";
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP database access (${c.identifier})`,
            classification: "requires_migration",
            severity: autoPdoD1 ? "info" : "warning",
            category: "database",
            explanation: autoPdoD1
              ? "PHP PDO prepared statements are compiled deterministically onto the Cloudflare D1 binding (env.DB); provision D1 and verify SQL dialect."
              : `Direct PHP ${c.identifier} database calls cannot execute natively in V8 Workers isolates and require query & binding adaptation.`,
            suggestedSolution:
              c.detail === "postgresql"
                ? "Configure Cloudflare Hyperdrive binding and refactor queries to TypeScript pg client."
                : "Provision Cloudflare D1 (`wrangler d1 create`), apply migrations/0001_*.sql, and set database_id in wrangler.jsonc.",
            deterministicMigrationAvailable: autoPdoD1 && phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "session") {
          sessionLocations.push({
            filePath: file.relativePath,
            line: c.line,
            construct: c.identifier
          });
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP session state (${c.identifier})`,
            classification: "requires_migration",
            severity: "info",
            category: "session",
            explanation:
              "PHP file-backed sessions are compiled deterministically onto Workers KV (env.SESSION_KV) with HTTP-only session cookies.",
            suggestedSolution:
              "Provision Workers KV (`wrangler kv namespace create SESSION_KV`) and set its ID in wrangler.jsonc.",
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "file_upload" || c.kind === "r2_write") {
          uploadLocations.push({
            filePath: file.relativePath,
            line: c.line,
            construct: c.identifier
          });
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature:
              c.kind === "r2_write"
                ? `PHP file write (${c.identifier}) -> Cloudflare R2`
                : `PHP multipart upload (${c.identifier}) -> Cloudflare R2`,
            classification: "requires_migration",
            severity: "info",
            category: "storage",
            explanation:
              "Local disk uploads/writes are compiled deterministically onto the Cloudflare R2 bucket binding (env.STORAGE.put()).",
            suggestedSolution:
              "Provision the R2 bucket (`wrangler r2 bucket create ...`) before production deploy.",
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "raw_request_body") {
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: "PHP raw request stream (php://input)",
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation: "Mapped deterministically to cached Web Standard `await request.text()`.",
            suggestedSolution: "No manual changes required.",
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "http_outbound") {
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP cURL HTTP client (${c.identifier})`,
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation: "Standard HTTP cURL calls are compiled deterministically to Web Standard `fetch()`.",
            suggestedSolution: "Ensure outbound API tokens are configured via `wrangler secret put`.",
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "readonly_file") {
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP read-only file/URL read (${c.identifier})`,
            classification: "requires_migration",
            severity: "info",
            category: "runtime",
            explanation: `Read-only ${c.identifier}() calls can be mapped to Workers Static Assets (env.ASSETS.fetch), bundled text assets, or Web Standard fetch().`,
            suggestedSolution:
              "Resolve local paths via Workers Static Assets / bundled read-only VFS and HTTP URLs via fetch().",
            deterministicMigrationAvailable: phpAst.deterministicConvertible,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "filesystem") {
          fsLocations.push({
            filePath: file.relativePath,
            line: c.line,
            construct: c.identifier
          });
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP local filesystem operation (${c.identifier})`,
            classification: "unsupported",
            severity: "error",
            category: "filesystem",
            explanation: `Local disk operation ${c.identifier}() is unsupported in Cloudflare Workers isolates.`,
            suggestedSolution: "Replace mutable disk storage with Cloudflare R2 or KV.",
            deterministicMigrationAvailable: false,
            aiMigrationAvailable: true
          });
        } else if (c.kind === "extension_or_exec") {
          const isCurl = c.identifier.startsWith("curl_");
          issues.push({
            id: nextIssueId(),
            filePath: file.relativePath,
            line: c.line,
            column: c.column,
            detectedFeature: `PHP extension/process call (${c.identifier})`,
            classification: isCurl ? "requires_migration" : "unsupported",
            severity: isCurl ? "warning" : "critical",
            category: "runtime",
            explanation: isCurl
              ? "PHP cURL extension calls must be rewritten to Web Standard fetch()."
              : `OS command execution (${c.identifier}) is strictly prohibited in Cloudflare Workers.`,
            suggestedSolution: isCurl
              ? "Replace curl_init/curl_exec with async fetch(url, init)."
              : "Move OS process execution to Cloudflare Containers or an external worker service.",
            deterministicMigrationAvailable: false,
            aiMigrationAvailable: isCurl
          });
        }
      }

      if (phpAst.classes.length > 0 || phpAst.isBladeTemplate) {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: phpAst.isBladeTemplate
            ? "Laravel Blade template"
            : `PHP class declaration (${phpAst.classes.join(", ")})`,
          classification: "requires_migration",
          severity: "warning",
          category: "framework",
          explanation:
            "Complex PHP OOP classes and framework templates cannot be safely converted via 1-to-1 deterministic AST rules without risking business logic errors.",
          suggestedSolution:
            "Review manually or run AI-Assisted Mode with patch validation enabled.",
          deterministicMigrationAvailable: false,
          aiMigrationAvailable: true
        });
      }

      // If simple PHP file had no superglobals/constructs yet (e.g. pure echo + function)
      if (
        phpAst.deterministicConvertible &&
        phpAst.superglobals.length === 0 &&
        phpAst.constructs.length === 0
      ) {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: "Simple PHP script / template",
          classification: "requires_migration",
          severity: "info",
          category: "runtime",
          explanation: "Simple PHP functions, loops, conditionals, and embedded HTML can be converted deterministically.",
          suggestedSolution: "Convert to TypeScript Workers fetch handler via deterministic PHP AST rules.",
          deterministicMigrationAvailable: true,
          aiMigrationAvailable: true
        });
      }
    } else if (file.language === "sql") {
      const sqlAst = analyzeSqlSource(file.content, file.relativePath);
      detectedSqlFiles.push(file.relativePath);
      for (const tbl of sqlAst.tables) detectedSqlTables.add(tbl);
      sqlDialectNotes.push(...sqlAst.dialectNotes);
      if (sqlAst.d1CompatibleSql) {
        d1SqlChunks.push(`-- Source: ${file.relativePath}\n${sqlAst.d1CompatibleSql}`);
      }
      if (sqlAst.detectedDialect === "postgresql") {
        detectedPostgresFiles.push(file.relativePath);
      } else if (sqlAst.detectedDialect === "mysql") {
        detectedMysqlFiles.push(file.relativePath);
      }

      issues.push({
        id: nextIssueId(),
        filePath: file.relativePath,
        detectedFeature: `SQL schema (${sqlAst.detectedDialect.toUpperCase()}, ${sqlAst.tables.length} table(s))`,
        classification: "requires_migration",
        severity: "info",
        category: "database",
        explanation: `Detected ${sqlAst.detectedDialect.toUpperCase()} SQL schema (${sqlAst.tables.join(", ") || "statements"}).`,
        suggestedSolution:
          sqlAst.detectedDialect === "postgresql"
            ? "Connect existing PostgreSQL database via Cloudflare Hyperdrive or migrate DDL to D1."
            : "Apply generated D1-compatible SQLite migration under migrations/0001_initial.sql or use Hyperdrive for existing MySQL.",
        deterministicMigrationAvailable: true,
        aiMigrationAvailable: true
      });
    } else if (file.relativePath.toLowerCase().endsWith(".htaccess")) {
      const hasRewriteRules = /^\s*RewriteRule\s+/im.test(file.content);
      if (hasRewriteRules) {
        issues.push({
          id: nextIssueId(),
          filePath: file.relativePath,
          detectedFeature: "Apache .htaccess mod_rewrite RewriteRule",
          classification: "requires_migration",
          severity: "info",
          category: "routing",
          explanation:
            "Apache .htaccess files are not read natively by Cloudflare Workers; RewriteRule directives must be compiled into the Worker request router.",
          suggestedSolution:
            "Deterministically convert RewriteRule patterns into Worker URL rewrite rules inside src/router/index.ts.",
          deterministicMigrationAvailable: true,
          aiMigrationAvailable: true
        });
      }
    }
  }

  // 3. Assemble Database Mappings (Section 13)
  const databaseMappings: DatabaseMappingSuggestion[] = [];
  if (detectedMysqlFiles.length > 0 || (detectedSqlFiles.length > 0 && detectedPostgresFiles.length === 0)) {
    databaseMappings.push({
      sourceEngine: "mysql",
      targetService: "d1",
      detectedTables: [...detectedSqlTables],
      sqlFiles: detectedSqlFiles,
      dialectNotes:
        sqlDialectNotes.length > 0
          ? [...new Set(sqlDialectNotes)]
          : ["Map MySQL queries to Cloudflare D1 (SQLite dialect) or use Hyperdrive for external MySQL."],
      generatedD1MigrationSql: d1SqlChunks.length > 0 ? d1SqlChunks.join("\n\n") : undefined,
      warnings: [
        "Production data is never migrated automatically; export and verify data separately before cutover.",
        "Configure real D1 database_id in wrangler.jsonc via `wrangler d1 create`."
      ]
    });
  }
  if (detectedPostgresFiles.length > 0) {
    databaseMappings.push({
      sourceEngine: "postgresql",
      targetService: "hyperdrive",
      detectedTables: [...detectedSqlTables],
      sqlFiles: detectedSqlFiles,
      dialectNotes: [
        ...new Set([
          ...sqlDialectNotes,
          "Use Cloudflare Hyperdrive for connection pooling and edge query acceleration to PostgreSQL."
        ])
      ],
      warnings: [
        "Production database credentials must never be committed; set Hyperdrive ID in wrangler.jsonc via `wrangler hyperdrive create`."
      ]
    });
  }

  // 4. Assemble Storage & Session Mappings (Section 13)
  const storageMappings: StorageMappingSuggestion[] = [];
  if (uploadLocations.length > 0) {
    storageMappings.push({
      sourceType: "file_upload",
      targetService: "r2",
      detectedLocations: uploadLocations,
      explanation:
        "Replace local disk file uploads (move_uploaded_file / multer) with Web Standard Request.formData() and Cloudflare R2 object storage bindings."
    });
  }
  if (fsLocations.length > 0) {
    storageMappings.push({
      sourceType: "local_filesystem",
      targetService: "r2",
      detectedLocations: fsLocations,
      explanation:
        "Replace mutable local filesystem reads/writes with Cloudflare R2 buckets or Workers KV."
    });
  }
  if (sessionLocations.length > 0) {
    storageMappings.push({
      sourceType: "session_storage",
      targetService: "durable_objects",
      detectedLocations: sessionLocations,
      explanation:
        "Replace server-local session files ($_SESSION / express-session) with signed HTTP-only cookies for lightweight state or Cloudflare Durable Objects / KV for server-revocable sessions."
    });
  }

  // 5. Compute exact issue counts (NO invented compatibility percentages per Section 14)
  const issueCounts = {
    compatible: issues.filter((i) => i.classification === "compatible").length,
    requiresMigration: issues.filter((i) => i.classification === "requires_migration").length,
    unsupported: issues.filter((i) => i.classification === "unsupported").length
  };

  const summary = `Analyzed ${project.files.length} file(s) (primary framework: ${project.primaryFramework}). Findings: ${issueCounts.compatible} compatible, ${issueCounts.requiresMigration} requiring migration, ${issueCounts.unsupported} unsupported.`;

  return {
    projectId: project.projectId,
    detectedLanguages: project.languages,
    primaryFramework: project.primaryFramework,
    frameworks: project.detectedFrameworks,
    dependencies: project.dependencies,
    entrypoints: project.entrypoints,
    routes,
    issues,
    issueCounts,
    databaseMappings,
    storageMappings,
    summary
  };
}
