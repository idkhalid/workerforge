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

export interface UrlRewriteRule {
  patternSource: string; // Regex matching pathname without leading slash, e.g. "^robots\\.txt$"
  caseInsensitive: boolean;
  targetPath: string; // e.g. "/seo.php"
  targetQuery: string; // e.g. "page=robots"
  appendQueryString: boolean; // QSA flag
  redirectStatus?: number; // If [R=301] or [R=302]
}

export function generateRouterSource(
  handlers: RegisteredRouteHandler[],
  rewrites: UrlRewriteRule[] = []
): string {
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
    `interface CompiledRewriteRule {`,
    `  regex: RegExp;`,
    `  targetPath: string;`,
    `  targetQuery: string;`,
    `  appendQueryString: boolean;`,
    `  redirectStatus?: number;`,
    `}`,
    ``,
    `const REWRITE_RULES: CompiledRewriteRule[] = [`
  ];

  for (const rw of rewrites) {
    lines.push(
      `  {`,
      `    regex: new RegExp(${JSON.stringify(rw.patternSource)}, ${JSON.stringify(
        rw.caseInsensitive ? "i" : ""
      )}),`,
      `    targetPath: ${JSON.stringify(rw.targetPath)},`,
      `    targetQuery: ${JSON.stringify(rw.targetQuery)},`,
      `    appendQueryString: ${rw.appendQueryString},`,
      ...(rw.redirectStatus ? [`    redirectStatus: ${rw.redirectStatus},`] : []),
      `  },`
    );
  }

  lines.push(
    `];`,
    ``,
    `const ROUTES: RouteEntry[] = [`
  );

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
    `  let activeRequest = request;`,
    `  let url = new URL(activeRequest.url);`,
    `  const relativePath = url.pathname.replace(/^\\/+/, "");`,
    ``,
    `  for (const rule of REWRITE_RULES) {`,
    `    const m = rule.regex.exec(relativePath);`,
    `    if (m) {`,
    `      let destPath = rule.targetPath.replace(/\\$(\\d+)/g, (_all, idx) => m[Number(idx)] ?? "");`,
    `      if (!destPath.startsWith("/") && !/^https?:\\/\\//i.test(destPath)) {`,
    `        destPath = "/" + destPath;`,
    `      }`,
    `      const destUrl = new URL(destPath, url.origin);`,
    `      if (rule.targetQuery) {`,
    `        const substitutedQuery = rule.targetQuery.replace(/\\$(\\d+)/g, (_all, idx) => encodeURIComponent(m[Number(idx)] ?? ""));`,
    `        const extraParams = new URLSearchParams(substitutedQuery);`,
    `        extraParams.forEach((v, k) => destUrl.searchParams.set(k, v));`,
    `      }`,
    `      if (rule.appendQueryString) {`,
    `        url.searchParams.forEach((v, k) => {`,
    `          if (!destUrl.searchParams.has(k)) destUrl.searchParams.set(k, v);`,
    `        });`,
    `      }`,
    `      if (rule.redirectStatus) {`,
    `        return Response.redirect(destUrl.toString(), rule.redirectStatus);`,
    `      }`,
    `      activeRequest = new Request(destUrl.toString(), activeRequest);`,
    `      url = destUrl;`,
    `      break;`,
    `    }`,
    `  }`,
    ``,
    `  const method = activeRequest.method.toUpperCase();`,
    `  const normalizedPath = url.pathname.length > 1 && url.pathname.endsWith("/")`,
    `    ? url.pathname.slice(0, -1)`,
    `    : url.pathname;`,
    ``,
    `  for (const entry of ROUTES) {`,
    `    const methodMatches = entry.method === "ANY" || entry.method === method;`,
    `    if (methodMatches && matchRoutePath(entry.path, normalizedPath)) {`,
    `      return await entry.handler(activeRequest, env, ctx);`,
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
