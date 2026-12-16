import {
  toWorkerSlug,
  type AnalysisResult,
  type MigrationPlan,
  type RequiredWorkersBindings,
  type TransformationResult
} from "@workerforge/shared";

export interface RegisteredRouteHandler {
  importIdentifier: string;
  importPath: string;
  routes: Array<{
    method: string; // "ANY" | "GET" | "POST" | ...
    paths: string[]; // e.g. ["/", "/index.php"] or ["/api/status", "/api/status.php"]
  }>;
}

export function generateRouterSource(handlers: RegisteredRouteHandler[]): string {
  const imports = handlers.map(
    (h) => `import { handle as ${h.importIdentifier} } from "${h.importPath}";`
  );

  const lines: string[] = [
    `import type { Env, ExecutionContext } from "../lib/env.js";`,
    ...imports,
    ``,
    `export type RouteHandlerFn = (`,
    `  request: Request,`,
    `  env: Env,`,
    `  ctx: ExecutionContext`,
    `) => Promise<Response> | Response;`,
    ``,
    `interface RouteEntry {`,
    `  method: string;`,
    `  path: string;`,
    `  handler: RouteHandlerFn;`,
    `}`,
    ``,
    `const ROUTES: RouteEntry[] = [`
  ];

  for (const h of handlers) {
    for (const r of h.routes) {
      for (const p of r.paths) {
        lines.push(
          `  { method: ${JSON.stringify(r.method)}, path: ${JSON.stringify(p)}, handler: ${h.importIdentifier} },`
        );
      }
    }
  }

  lines.push(
    `];`,
    ``,
    `function matchRoutePath(pattern: string, pathname: string): boolean {`,
    `  if (pattern === pathname) return true;`,
    `  if (pattern.endsWith("/*")) {`,
    `    const prefix = pattern.slice(0, -1);`,
    `    return pathname.startsWith(prefix);`,
    `  }`,
    `  if (pattern.includes(":")) {`,
    `    const patParts = pattern.split("/").filter(Boolean);`,
    `    const urlParts = pathname.split("/").filter(Boolean);`,
    `    if (patParts.length !== urlParts.length) return false;`,
    `    return patParts.every((seg, i) => seg.startsWith(":") || seg === urlParts[i]);`,
    `  }`,
    `  return false;`,
    `}`,
    ``,
    `export async function dispatchRoute(`,
    `  request: Request,`,
    `  env: Env,`,
    `  ctx: ExecutionContext`,
    `): Promise<Response | null> {`,
    `  const url = new URL(request.url);`,
    `  const method = request.method.toUpperCase();`,
    `  const normalizedPath = url.pathname.length > 1 && url.pathname.endsWith("/")`,
    `    ? url.pathname.slice(0, -1)`,
    `    : url.pathname;`,
    ``,
    `  for (const entry of ROUTES) {`,
    `    const methodMatches = entry.method === "ANY" || entry.method === method;`,
    `    if (methodMatches && matchRoutePath(entry.path, normalizedPath)) {`,
    `      return await entry.handler(request, env, ctx);`,
    `    }`,
    `  }`,
    `  return null;`,
    `}`
  );

  return lines.join("\n") + "\n";
}

export function generateWorkerEntrypointSource(params: {
  bindings: RequiredWorkersBindings;
  hasRouter: boolean;
  delegatedEntrypointImport?: string;
}): string {
  const { bindings, hasRouter, delegatedEntrypointImport } = params;

  if (delegatedEntrypointImport) {
    const lines: string[] = [
      `import type { Env, ExecutionContext } from "./lib/env.js";`,
      `import { handle as delegatedHandler } from "${delegatedEntrypointImport}";`,
      ``,
      `export default {`,
      `  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {`,
      `    const response = await delegatedHandler(request, env, ctx);`
    ];
    if (bindings.staticAssets) {
      lines.push(
        `    if (response.status === 404) {`,
        `      return env.ASSETS.fetch(request);`,
        `    }`
      );
    }
    lines.push(`    return response;`, `  }`, `};`);
    return lines.join("\n") + "\n";
  }

  const lines: string[] = [
    `import type { Env, ExecutionContext } from "./lib/env.js";`
  ];
  if (hasRouter) {
    lines.push(`import { dispatchRoute } from "./router/index.js";`);
  }

  lines.push(
    ``,
    `export default {`,
    `  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {`
  );

  if (hasRouter) {
    lines.push(
      `    const routed = await dispatchRoute(request, env, ctx);`,
      `    if (routed) {`,
      `      return routed;`,
      `    }`
    );
  }

  if (bindings.staticAssets) {
    lines.push(`    return env.ASSETS.fetch(request);`);
  } else {
    lines.push(
      `    return new Response(JSON.stringify({ error: "Not Found" }), {`,
      `      status: 404,`,
      `      headers: { "Content-Type": "application/json; charset=utf-8" }`,
      `    });`
    );
  }

  lines.push(`  }`, `};`);
  return lines.join("\n") + "\n";
}

export function generateTargetPackageJson(projectName: string): string {
  const slug = toWorkerSlug(projectName);
  return (
    JSON.stringify(
      {
        name: slug,
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: {
          dev: "wrangler dev",
          deploy: "wrangler deploy",
          "check:dry-run": "wrangler deploy --dry-run",
          typecheck: "tsc --noEmit"
        },
        devDependencies: {
          typescript: "^5.7.3",
          wrangler: "^4.14.0"
        }
      },
      null,
      2
    ) + "\n"
  );
}

export function generateTargetTsconfigJson(): string {
  return (
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ES2022",
          moduleResolution: "Bundler",
          lib: ["ES2022", "WebWorker"],
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          isolatedModules: true
        },
        include: ["src/**/*.ts"]
      },
      null,
      2
    ) + "\n"
  );
}

export function generateDevVarsExample(bindings: RequiredWorkersBindings): string | null {
  const secretKeys = bindings.envVars.filter((k) =>
    /(?:SECRET|PASSWORD|KEY|TOKEN|URL)/i.test(k)
  );
  if (secretKeys.length === 0 && bindings.envVars.length === 0) {
    return null;
  }
  const keys = secretKeys.length > 0 ? secretKeys : bindings.envVars;
  return (
    [
      "# Copy this file to .dev.vars for local Wrangler development",
      "# Never commit real production secrets to version control",
      ...keys.map((k) => `${k}=replace-with-local-value`)
    ].join("\n") + "\n"
  );
}

export function generateMigrationReportMarkdown(params: {
  projectName: string;
  analysis: AnalysisResult;
  plan: MigrationPlan;
  transformation: TransformationResult;
}): string {
  const { projectName, analysis, plan, transformation } = params;
  const manualPatches = transformation.patches.filter((p) => p.requiresManualReview);

  const lines: string[] = [
    `# Migration Report — ${projectName}`,
    ``,
    `- **Generated By**: WorkerForge v0.2.0`,
    `- **Migration Mode**: \`${plan.mode}\``,
    `- **Detected Primary Framework**: \`${analysis.primaryFramework}\``,
    `- **Issue Summary**: ${analysis.issueCounts.compatible} compatible, ${analysis.issueCounts.requiresMigration} migrated/requiring adaptation, ${analysis.issueCounts.unsupported} unsupported`,
    ``
  ];

  if (plan.mode === "ai_assisted") {
    lines.push(
      `## AI Assistance Summary`,
      ``,
      `- **Semantic Tasks Attempted**: ${transformation.aiTasksAttempted}`,
      `- **Semantic Tasks Applied**: ${transformation.aiTasksSucceeded}`,
      `- **Fallback to Deterministic/Manual Stub**: ${transformation.aiTasksFallback}`,
      ``
    );
  }

  lines.push(
    `## Generated Files (${transformation.patches.length})`,
    ``,
    `| Target File | Source File | Applied By | Manual Review Required |`,
    `|---|---|---|---|`,
    ...transformation.patches.map(
      (p) =>
        `| \`${p.targetFile}\` | ${p.sourceFile ? `\`${p.sourceFile}\`` : "—"} | \`${p.appliedBy}\` | ${
          p.requiresManualReview ? "**YES**" : "No"
        } |`
    ),
    ``
  );

  if (plan.manualActionItems.length > 0 || manualPatches.length > 0) {
    lines.push(`## Required Manual Actions Before Production Deployment`, ``);
    for (const item of plan.manualActionItems) {
      lines.push(`- [ ] ${item}`);
    }
    for (const mp of manualPatches) {
      for (const note of mp.notes) {
        lines.push(`- [ ] \`${mp.targetFile}\`: ${note}`);
      }
    }
    lines.push(``);
  }

  if (transformation.unresolvedIssues.length > 0) {
    lines.push(`## Unresolved Compatibility Findings`, ``);
    for (const iss of transformation.unresolvedIssues) {
      lines.push(
        `- **\`${iss.filePath}\`${iss.line ? `:${iss.line}` : ""}** (${iss.classification} / ${iss.severity}): ${iss.detectedFeature} — ${iss.explanation} *Suggested fix:* ${iss.suggestedSolution}`
      );
    }
    lines.push(``);
  }

  return lines.join("\n");
}

export function generateTargetReadmeMarkdown(params: {
  projectName: string;
  bindings: RequiredWorkersBindings;
}): string {
  const slug = toWorkerSlug(params.projectName);
  const lines = [
    `# ${params.projectName} (Cloudflare Workers)`,
    ``,
    `Migrated to Cloudflare Workers using **WorkerForge v0.2.0**.`,
    ``,
    `## Local Development`,
    ``,
    `\`\`\`bash`,
    `npm install`,
    `npx wrangler dev`,
    `\`\`\``,
    ``,
    `## Deployment`,
    ``,
    `\`\`\`bash`,
    `npx wrangler deploy --dry-run`,
    `npx wrangler deploy`,
    `\`\`\``
  ];

  if (params.bindings.d1Databases.length > 0) {
    lines.push(
      ``,
      `## Cloudflare D1 Database Setup`,
      ``,
      `1. Create your D1 database: \`npx wrangler d1 create ${slug}-db\``,
      `2. Replace \`<REPLACE_WITH_D1_DATABASE_ID>\` in \`wrangler.jsonc\` with the returned ID.`,
      `3. Apply SQL migrations locally: \`npx wrangler d1 migrations apply ${slug}-db --local\``
    );
  }

  if (params.bindings.r2Buckets.length > 0) {
    lines.push(
      ``,
      `## Cloudflare R2 Bucket Setup`,
      ``,
      `Create the configured bucket before deploying: \`npx wrangler r2 bucket create ${slug}-storage\``
    );
  }

  return lines.join("\n") + "\n";
}
