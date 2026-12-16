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

const ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "delete",
  "patch",
  "options",
  "head",
  "all"
]);

const UNSUPPORTED_EXPRESS_IMPORTS = new Set([
  "child_process",
  "node:child_process",
  "fs",
  "node:fs",
  "fs/promises",
  "net",
  "node:net",
  "puppeteer",
  "sqlite3",
  "better-sqlite3",
  "multer",
  "express-session"
]);

export function transformExpressToWorkersTs(params: {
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

  const bad = analysis.imports.filter((i) =>
    UNSUPPORTED_EXPRESS_IMPORTS.has(i.source)
  );
  if (bad.length > 0) {
    return {
      code: "",
      converted: false,
      reason: `Express module uses unsupported dependencies/APIs (${bad.map((b) => b.source).join(", ")})`
    };
  }

  const ast = parseBabelAst(params.sourceCode, params.isTypeScript);
  let appVarName = "app";
  let routeCount = 0;

  traverseBabelAst(ast, {
    ImportDeclaration(astPath) {
      const mod = astPath.node.source.value;
      if (["express", "cors", "body-parser", "dotenv", "dotenv/config"].includes(mod)) {
        astPath.remove();
      }
    },

    VariableDeclaration(astPath) {
      astPath.node.declarations = astPath.node.declarations.filter((decl) => {
        // Remove const express = require('express') / cors / body-parser / dotenv
        if (
          t.isCallExpression(decl.init) &&
          t.isIdentifier(decl.init.callee, { name: "require" }) &&
          decl.init.arguments[0] &&
          t.isStringLiteral(decl.init.arguments[0]) &&
          ["express", "cors", "body-parser", "dotenv"].includes(
            decl.init.arguments[0].value
          )
        ) {
          return false;
        }
        // Replace const app = express() -> captured appVarName (provided by Workers micro-router)
        if (
          t.isCallExpression(decl.init) &&
          t.isIdentifier(decl.init.callee, { name: "express" })
        ) {
          if (t.isIdentifier(decl.id)) {
            appVarName = decl.id.name;
          }
          return false;
        }
        return true;
      });
      if (astPath.node.declarations.length === 0) {
        astPath.remove();
      }
    },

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
      if (
        t.isMemberExpression(call.callee) &&
        t.isIdentifier(call.callee.object, { name: appVarName }) &&
        t.isIdentifier(call.callee.property)
      ) {
        const prop = call.callee.property.name;
        if (prop === "listen" || prop === "use" || prop === "set") {
          astPath.remove();
          return;
        }
        if (
          ROUTE_METHODS.has(prop) &&
          call.arguments.length >= 2 &&
          t.isStringLiteral(call.arguments[0])
        ) {
          routeCount += 1;
        }
      }
    }
  });

  if (routeCount === 0) {
    return {
      code: "",
      converted: false,
      reason: "No static Express HTTP route registrations (app.get/post/...) detected"
    };
  }

  const transformedCode = generateFromBabelAst(ast).code;

  const output = [
    `// Deterministically migrated from Express (${params.sourcePath}) via Babel AST`,
    `import type { Env, ExecutionContext } from "${params.envImportPath}";`,
    ``,
    `interface ExpressReqShim {`,
    `  method: string;`,
    `  path: string;`,
    `  url: string;`,
    `  query: Record<string, string>;`,
    `  params: Record<string, string>;`,
    `  headers: Record<string, string>;`,
    `  body: any;`,
    `  get(name: string): string | undefined;`,
    `}`,
    ``,
    `interface ExpressResShim {`,
    `  status(code: number): ExpressResShim;`,
    `  set(name: string, value: string): ExpressResShim;`,
    `  header(name: string, value: string): ExpressResShim;`,
    `  json(payload: unknown): void;`,
    `  send(payload: unknown): void;`,
    `  redirect(url: string, code?: number): void;`,
    `}`,
    ``,
    `function matchExpressRoute(pattern: string, pathname: string): Record<string, string> | null {`,
    `  if (pattern === pathname) return {};`,
    `  const patSegs = pattern.split("/").filter(Boolean);`,
    `  const urlSegs = pathname.split("/").filter(Boolean);`,
    `  if (patSegs.length !== urlSegs.length) return null;`,
    `  const params: Record<string, string> = {};`,
    `  for (let i = 0; i < patSegs.length; i++) {`,
    `    const p = patSegs[i]!;`,
    `    const u = urlSegs[i]!;`,
    `    if (p.startsWith(":")) params[p.slice(1)] = decodeURIComponent(u);`,
    `    else if (p !== u) return null;`,
    `  }`,
    `  return params;`,
    `}`,
    ``,
    `function createExpressWorkerRouter() {`,
    `  const routes: Array<{ method: string; pattern: string; handler: (req: any, res: any) => unknown }> = [];`,
    `  const register = (method: string) => (pattern: string, ...handlers: Array<(req: any, res: any) => unknown>) => {`,
    `    const fn = handlers[handlers.length - 1];`,
    `    if (fn) routes.push({ method, pattern, handler: fn });`,
    `  };`,
    `  return {`,
    `    routes,`,
    `    get: register("GET"),`,
    `    post: register("POST"),`,
    `    put: register("PUT"),`,
    `    delete: register("DELETE"),`,
    `    patch: register("PATCH"),`,
    `    options: register("OPTIONS"),`,
    `    head: register("HEAD"),`,
    `    all: register("ALL")`,
    `  };`,
    `}`,
    ``,
    `export async function handle(`,
    `  request: Request,`,
    `  env: Env,`,
    `  _ctx: ExecutionContext`,
    `): Promise<Response> {`,
    `  const ${appVarName} = createExpressWorkerRouter();`,
    ...transformedCode.split("\n").map((l) => `  ${l}`),
    ``,
    `  const url = new URL(request.url);`,
    `  const method = request.method.toUpperCase();`,
    `  const pathname = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;`,
    ``,
    `  for (const r of ${appVarName}.routes) {`,
    `    if (r.method !== "ALL" && r.method !== method) continue;`,
    `    const params = matchExpressRoute(r.pattern, pathname);`,
    `    if (!params) continue;`,
    ``,
    `    let parsedBody: any = undefined;`,
    `    if (method !== "GET" && method !== "HEAD") {`,
    `      const ct = (request.headers.get("content-type") ?? "").toLowerCase();`,
    `      try {`,
    `        if (ct.includes("application/json")) parsedBody = await request.json();`,
    `        else if (ct.includes("form")) {`,
    `          const fd = await request.formData();`,
    `          parsedBody = Object.fromEntries(fd.entries());`,
    `        } else parsedBody = await request.text();`,
    `      } catch {`,
    `        parsedBody = undefined;`,
    `      }`,
    `    }`,
    ``,
    `    const headersObj = Object.fromEntries(request.headers.entries());`,
    `    const reqShim: ExpressReqShim = {`,
    `      method,`,
    `      path: url.pathname,`,
    `      url: url.pathname + url.search,`,
    `      query: Object.fromEntries(url.searchParams.entries()),`,
    `      params,`,
    `      headers: headersObj,`,
    `      body: parsedBody,`,
    `      get(name: string) { return request.headers.get(name) ?? undefined; }`,
    `    };`,
    ``,
    `    let statusCode = 200;`,
    `    const resHeaders = new Headers();`,
    `    let responseBody = "";`,
    `    let sent = false;`,
    ``,
    `    return await new Promise<Response>((resolve) => {`,
    `      const finish = () => {`,
    `        if (sent) return;`,
    `        sent = true;`,
    `        resolve(new Response(responseBody, { status: statusCode, headers: resHeaders }));`,
    `      };`,
    `      const resShim: ExpressResShim = {`,
    `        status(code: number) { statusCode = code; return resShim; },`,
    `        set(name: string, value: string) { resHeaders.set(name, value); return resShim; },`,
    `        header(name: string, value: string) { resHeaders.set(name, value); return resShim; },`,
    `        json(payload: unknown) {`,
    `          if (!resHeaders.has("Content-Type")) resHeaders.set("Content-Type", "application/json; charset=utf-8");`,
    `          responseBody = JSON.stringify(payload);`,
    `          finish();`,
    `        },`,
    `        send(payload: unknown) {`,
    `          if (typeof payload === "object" && payload !== null) {`,
    `            if (!resHeaders.has("Content-Type")) resHeaders.set("Content-Type", "application/json; charset=utf-8");`,
    `            responseBody = JSON.stringify(payload);`,
    `          } else {`,
    `            if (!resHeaders.has("Content-Type")) resHeaders.set("Content-Type", "text/html; charset=utf-8");`,
    `            responseBody = String(payload ?? "");`,
    `          }`,
    `          finish();`,
    `        },`,
    `        redirect(target: string, code = 302) {`,
    `          statusCode = code;`,
    `          resHeaders.set("Location", target);`,
    `          finish();`,
    `        }`,
    `      };`,
    `      Promise.resolve(r.handler(reqShim, resShim)).then(() => {`,
    `        if (!sent) finish();`,
    `      });`,
    `    });`,
    `  }`,
    ``,
    `  return new Response(JSON.stringify({ error: "Not Found" }), {`,
    `    status: 404,`,
    `    headers: { "Content-Type": "application/json; charset=utf-8" }`,
    `  });`,
    `}`,
    ``
  ].join("\n");

  return {
    code: output,
    converted: true
  };
}

export class ExpressAdapter implements FrameworkAdapter {
  public readonly id = "express" as const;
  public readonly name = "Express.js";
  public readonly priority = "P2" as const;
  public readonly supportedFeatures = [
    "app.get / post / put / delete / patch / all route handlers",
    "Route path parameters (:id), req.query, JSON/form req.body",
    "res.status(), res.json(), res.send(), res.set(), res.redirect()",
    "process.env.VAR -> Workers env bindings"
  ];
  public readonly unsupportedFeatures = [
    "Stateful disk-backed middleware (multer local disk, express-session memory/file store)",
    "Express view engines reading .ejs/.pug templates dynamically from local disk"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const hasExpress = project.dependencies.some((d) => d.name === "express");
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected: hasExpress,
      confidence: hasExpress ? "high" : "low",
      priority: this.priority,
      evidence: hasExpress ? ["package.json depends on 'express'"] : []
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
      summary: `Express.js project (${project.files.length} file(s)).`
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

        const converted = transformExpressToWorkersTs({
          sourceCode: file.content,
          sourcePath: file.relativePath,
          isTypeScript: file.language === "typescript",
          envImportPath
        });

        if (converted.converted) {
          logs.push({
            timestamp: new Date().toISOString(),
            stage: "express-deterministic",
            level: "info",
            filePath: file.relativePath,
            message: `Converted Express routes in ${file.relativePath} -> ${targetFile} via Babel AST`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: converted.code,
            appliedBy: "deterministic",
            ruleIds: ["express:ast-routes-to-workers", "express:process-env-to-bindings"],
            notes: [],
            requiresManualReview: false
          });
        } else {
          const reason = converted.reason ?? "Express construct requires manual refactoring";
          logs.push({
            timestamp: new Date().toISOString(),
            stage: "express-deterministic",
            level: "warn",
            filePath: file.relativePath,
            message: `Express module ${file.relativePath} marked for manual review (${reason})`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: generateManualMigrationStubTs({
              sourcePath: file.relativePath,
              envImportPath,
              reasons: [reason]
            }),
            appliedBy: "deterministic",
            ruleIds: ["express:manual-migration-stub"],
            notes: [reason],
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
    const entry =
      handlerPatches.find(
        (p) => p.sourceFile && project.entrypoints.includes(p.sourceFile)
      ) ?? handlerPatches[0]!;
    return {
      delegatedEntrypointImport: `./${entry.targetFile
        .replace(/^src\//, "")
        .replace(/\.ts$/, ".js")}`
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
