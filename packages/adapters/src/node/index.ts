import path from "node:path";
import {
  analyzeJsOrTsSource,
  babelTypes as t,
  generateFromBabelAst,
  parseBabelAst,
  traverseBabelAst
} from "@workerforge/parsers";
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

const UNSUPPORTED_NODE_IMPORTS = new Set([
  "child_process",
  "node:child_process",
  "cluster",
  "node:cluster",
  "dgram",
  "node:dgram",
  "net",
  "node:net",
  "tls",
  "node:tls",
  "worker_threads",
  "node:worker_threads",
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "puppeteer",
  "playwright",
  "sqlite3",
  "better-sqlite3"
]);

/**
 * Deterministically transforms a Node.js http.createServer source file into a
 * Cloudflare Workers Fetch handler using Babel AST transformations.
 */
export function transformNodeHttpToWorkersTs(params: {
  sourceCode: string;
  sourcePath: string;
  isTypeScript: boolean;
  envImportPath: string;
}): { code: string; converted: boolean; reason?: string } {
  const analysis = analyzeJsOrTsSource(
    params.sourceCode,
    params.sourcePath,
    params.isTypeScript
  );

  if (!analysis.syntaxValid) {
    return {
      code: "",
      converted: false,
      reason: `Syntax error: ${analysis.parseError}`
    };
  }

  const badImports = analysis.imports.filter((i) =>
    UNSUPPORTED_NODE_IMPORTS.has(i.source)
  );
  if (badImports.length > 0) {
    return {
      code: "",
      converted: false,
      reason: `Uses unsupported Node.js modules (${badImports.map((b) => b.source).join(", ")})`
    };
  }

  if (analysis.usesWorkersFetchExport) {
    return {
      code: params.sourceCode,
      converted: true
    };
  }

  const ast = parseBabelAst(params.sourceCode, params.isTypeScript);
  let extractedServerHandler: t.Expression | null = null;
  let serverVarName: string | null = null;

  traverseBabelAst(ast, {
    // Strip require('http') / require('dotenv')
    VariableDeclaration(astPath) {
      astPath.node.declarations = astPath.node.declarations.filter((decl) => {
        if (
          t.isCallExpression(decl.init) &&
          t.isIdentifier(decl.init.callee, { name: "require" }) &&
          decl.init.arguments.length >= 1 &&
          t.isStringLiteral(decl.init.arguments[0])
        ) {
          const mod = decl.init.arguments[0].value;
          if (["http", "node:http", "https", "node:https", "dotenv"].includes(mod)) {
            return false;
          }
        }
        // Capture const server = http.createServer((req, res) => { ... })
        if (
          t.isCallExpression(decl.init) &&
          t.isMemberExpression(decl.init.callee) &&
          t.isIdentifier(decl.init.callee.property, { name: "createServer" }) &&
          decl.init.arguments.length >= 1 &&
          t.isExpression(decl.init.arguments[0])
        ) {
          extractedServerHandler = decl.init.arguments[0];
          if (t.isIdentifier(decl.id)) {
            serverVarName = decl.id.name;
          }
          return false;
        }
        return true;
      });
      if (astPath.node.declarations.length === 0) {
        astPath.remove();
      }
    },

    ImportDeclaration(astPath) {
      const mod = astPath.node.source.value;
      if (["http", "node:http", "https", "node:https", "dotenv", "dotenv/config"].includes(mod)) {
        astPath.remove();
      }
    },

    // Rewrite process.env.KEY -> env.KEY
    MemberExpression(astPath) {
      if (
        t.isMemberExpression(astPath.node.object) &&
        t.isIdentifier(astPath.node.object.object, { name: "process" }) &&
        t.isIdentifier(astPath.node.object.property, { name: "env" }) &&
        t.isIdentifier(astPath.node.property)
      ) {
        astPath.replaceWith(
          t.memberExpression(t.identifier("env"), t.identifier(astPath.node.property.name))
        );
      }
    },

    ExpressionStatement(astPath) {
      if (!t.isCallExpression(astPath.node.expression)) return;
      const call = astPath.node.expression;

      // dotenv.config()
      if (
        t.isMemberExpression(call.callee) &&
        t.isIdentifier(call.callee.property, { name: "config" }) &&
        t.isIdentifier(call.callee.object, { name: "dotenv" })
      ) {
        astPath.remove();
        return;
      }

      // http.createServer(...).listen(...) or standalone http.createServer(...)
      if (
        t.isMemberExpression(call.callee) &&
        t.isIdentifier(call.callee.property, { name: "listen" })
      ) {
        if (
          t.isCallExpression(call.callee.object) &&
          t.isMemberExpression(call.callee.object.callee) &&
          t.isIdentifier(call.callee.object.callee.property, { name: "createServer" }) &&
          call.callee.object.arguments[0] &&
          t.isExpression(call.callee.object.arguments[0])
        ) {
          extractedServerHandler = call.callee.object.arguments[0];
          astPath.remove();
          return;
        }
        if (
          serverVarName &&
          t.isIdentifier(call.callee.object, { name: serverVarName })
        ) {
          astPath.remove();
          return;
        }
      }
    }
  });

  if (!extractedServerHandler) {
    return {
      code: "",
      converted: false,
      reason: "No http.createServer handler or Workers fetch export found in entrypoint"
    };
  }

  const transformedBody = generateFromBabelAst(ast).code;
  const handlerExprCode = generateFromBabelAst(extractedServerHandler).code;

  const output = [
    `// Deterministically migrated from ${params.sourcePath} via Babel AST`,
    `import type { Env, ExecutionContext } from "${params.envImportPath}";`,
    ``,
    `interface NodeReqShim {`,
    `  method: string;`,
    `  url: string;`,
    `  headers: Record<string, string>;`,
    `  body: string;`,
    `}`,
    ``,
    `interface NodeResShim {`,
    `  statusCode: number;`,
    `  setHeader(name: string, value: string): void;`,
    `  writeHead(statusCode: number, headers?: Record<string, string>): NodeResShim;`,
    `  write(chunk: string): void;`,
    `  end(chunk?: string): void;`,
    `}`,
    ``,
    `export async function handle(`,
    `  request: Request,`,
    `  env: Env,`,
    `  _ctx: ExecutionContext`,
    `): Promise<Response> {`,
    ...transformedBody.split("\n").map((line) => `  ${line}`),
    ``,
    `  const parsedUrl = new URL(request.url);`,
    `  const rawBody = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();`,
    `  const reqShim: NodeReqShim = {`,
    `    method: request.method.toUpperCase(),`,
    `    url: parsedUrl.pathname + parsedUrl.search,`,
    `    headers: Object.fromEntries(request.headers.entries()),`,
    `    body: rawBody`,
    `  };`,
    ``,
    `  const resHeaders = new Headers();`,
    `  const chunks: string[] = [];`,
    `  let resolved = false;`,
    ``,
    `  return await new Promise<Response>((resolve) => {`,
    `    const finalize = () => {`,
    `      if (resolved) return;`,
    `      resolved = true;`,
    `      resolve(new Response(chunks.join(""), { status: resShim.statusCode, headers: resHeaders }));`,
    `    };`,
    `    const resShim: NodeResShim = {`,
    `      statusCode: 200,`,
    `      setHeader(name: string, value: string) {`,
    `        resHeaders.set(name, String(value));`,
    `      },`,
    `      writeHead(code: number, hdrs?: Record<string, string>) {`,
    `        resShim.statusCode = code;`,
    `        if (hdrs) {`,
    `          for (const [k, v] of Object.entries(hdrs)) {`,
    `            resHeaders.set(k, String(v));`,
    `          }`,
    `        }`,
    `        return resShim;`,
    `      },`,
    `      write(chunk: string) {`,
    `        chunks.push(String(chunk));`,
    `      },`,
    `      end(chunk?: string) {`,
    `        if (chunk !== undefined) chunks.push(String(chunk));`,
    `        finalize();`,
    `      }`,
    `    };`,
    ``,
    `    const nodeHandler: (req: any, res: any) => unknown = ${handlerExprCode};`,
    `    Promise.resolve(nodeHandler(reqShim, resShim)).then(() => {`,
    `      if (!resolved) finalize();`,
    `    });`,
    `  });`,
    `}`,
    ``
  ].join("\n");

  return {
    code: output,
    converted: true
  };
}

export class NodeAdapter implements FrameworkAdapter {
  public readonly id = "node" as const;
  public readonly name = "Node.js Backend";
  public readonly priority = "P1" as const;
  public readonly supportedFeatures = [
    "http.createServer request/response handlers -> Workers Fetch handler",
    "process.env.VAR -> Workers env bindings & .dev.vars.example",
    "nodejs_compat built-in modules (crypto, buffer, path, util, url, stream, events)"
  ];
  public readonly unsupportedFeatures = [
    "child_process OS subprocess execution",
    "net.createServer / tls.createServer / dgram raw listening sockets",
    "Persistent local filesystem mutations (fs.writeFileSync / appendFileSync)",
    "Native C++ addons (sqlite3, bcrypt, puppeteer local Chromium)"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const hasPkg = project.files.some((f) => f.relativePath === "package.json");
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected: hasPkg,
      confidence: hasPkg ? "medium" : "low",
      priority: this.priority,
      evidence: hasPkg ? ["Found package.json in server JavaScript/TypeScript project"] : []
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
      summary: `Node.js project (${project.files.length} file(s)).`
    };
  }

  async plan(project: ProjectContext): Promise<MigrationPlan> {
    return {
      projectId: project.projectId,
      adapterId: this.id,
      mode: project.config.mode,
      tasks: [],
      bindings: {
        staticAssets: false,
        nodejsCompat: true,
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
    const patches: FileTransformationPatch[] = [];

    const badDeps = project.dependencies.filter(
      (d) => d.workersCompatible === "unsupported"
    );

    for (const file of project.files) {
      if (shouldCopyAsPublicAsset(project, file)) {
        patches.push(transformStaticAssetFile(file, logs));
        continue;
      }

      if (
        (file.language === "javascript" || file.language === "typescript") &&
        file.content !== undefined
      ) {
        const cleanSlug = file.relativePath
          .replace(/^src\//, "")
          .replace(/\.[cm]?[jt]sx?$/i, "");
        const targetFile = `src/handlers/${cleanSlug}.ts`;
        const fromDir = path.posix.dirname(targetFile);
        const relEnv = path.posix.relative(fromDir, "src/lib/env.js");
        const envImportPath = relEnv.startsWith(".") ? relEnv : `./${relEnv}`;

        const converted = transformNodeHttpToWorkersTs({
          sourceCode: file.content,
          sourcePath: file.relativePath,
          isTypeScript: file.language === "typescript",
          envImportPath
        });

        if (converted.converted && badDeps.length === 0) {
          logs.push({
            timestamp: new Date().toISOString(),
            stage: "node-deterministic",
            level: "info",
            filePath: file.relativePath,
            message: `Converted Node.js HTTP module ${file.relativePath} -> ${targetFile} via Babel AST`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: converted.code,
            appliedBy: "deterministic",
            ruleIds: ["node:http-createServer-to-fetch", "node:process-env-to-bindings"],
            notes: [],
            requiresManualReview: false
          });
        } else {
          const reasons: string[] = [];
          if (converted.reason) reasons.push(converted.reason);
          for (const dep of badDeps) {
            reasons.push(`Unsupported dependency '${dep.name}': ${dep.notes ?? "incompatible with Workers"}`);
          }
          logs.push({
            timestamp: new Date().toISOString(),
            stage: "node-deterministic",
            level: "warn",
            filePath: file.relativePath,
            message: `Node module ${file.relativePath} requires manual migration (${reasons.join("; ")})`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: generateManualMigrationStubTs({
              sourcePath: file.relativePath,
              envImportPath,
              reasons
            }),
            appliedBy: "deterministic",
            ruleIds: ["node:manual-migration-stub"],
            notes: reasons,
            requiresManualReview: true
          });
        }
      }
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

  getRouteMetadata(
    project: ProjectContext,
    _plan: MigrationPlan,
    patches: FileTransformationPatch[]
  ): { delegatedEntrypointImport?: string } {
    const handlerPatches = patches.filter((p) => p.targetFile.startsWith("src/handlers/"));
    if (handlerPatches.length === 0) return {};

    // Match primary project entrypoint if available
    const entry =
      handlerPatches.find(
        (p) => p.sourceFile && project.entrypoints.includes(p.sourceFile)
      ) ?? handlerPatches[0]!;

    const rel = `./${entry.targetFile.replace(/^src\//, "").replace(/\.ts$/, ".js")}`;
    return { delegatedEntrypointImport: rel };
  }

  async validate(
    project: ProjectContext,
    generatedFiles?: Map<string, string>
  ): Promise<ValidationResult> {
    const plan = await this.plan(project);
    return validateGeneratedStaticBundle(plan, generatedFiles);
  }
}
