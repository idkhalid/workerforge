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
  primaryFramework?: string;
  hasD1Migrations?: boolean;
  hasPublicConfigJs?: boolean;
  manualActionCount?: number;
}): string {
  const {
    projectName,
    bindings,
    primaryFramework,
    hasD1Migrations = false,
    hasPublicConfigJs = false,
    manualActionCount = 0
  } = params;
  const slug = toWorkerSlug(projectName);

  const secretKeys = bindings.envVars.filter((k) =>
    /(?:SECRET|PASSWORD|KEY|TOKEN|URL)/i.test(k)
  );
  const plainVarKeys = bindings.envVars.filter((k) => !secretKeys.includes(k));

  const requiredServices: string[] = [];
  if (bindings.staticAssets) requiredServices.push("Workers Static Assets");
  if (bindings.nodejsCompat) requiredServices.push("`nodejs_compat`");
  if (bindings.d1Databases.length > 0) requiredServices.push("Cloudflare D1");
  if (bindings.r2Buckets.length > 0) requiredServices.push("Cloudflare R2");
  if (bindings.kvNamespaces.length > 0) requiredServices.push("Workers KV");
  if (bindings.hyperdriveConfigs.length > 0) requiredServices.push("Cloudflare Hyperdrive");

  let stepNum = 1;
  const lines: string[] = [
    `# ${projectName} (Cloudflare Workers)`,
    ``,
    `Migrated to Cloudflare Workers using **WorkerForge v0.2.0**${
      primaryFramework ? ` (source framework: \`${primaryFramework}\`)` : ""
    }.`,
    ``
  ];

  if (requiredServices.length > 0) {
    lines.push(
      `**Detected Cloudflare Services / Flags:** ${requiredServices.join(", ")}`,
      ``
    );
  }

  // Step 1: Install dependencies
  lines.push(
    `## ${stepNum++}. Install Dependencies`,
    ``,
    `\`\`\`bash`,
    `npm install`,
    `\`\`\``,
    ``
  );

  // Step 2: Authenticate Wrangler (OAuth or API Token)
  lines.push(
    `## ${stepNum++}. Authenticate with Cloudflare (Wrangler)`,
    ``,
    `Option A — Interactive browser login (recommended for local machines):`,
    ``,
    `\`\`\`bash`,
    `npx wrangler login`,
    `npx wrangler whoami`,
    `\`\`\``,
    ``,
    `Option B — Using a Cloudflare API Token (CI/CD or headless terminals):`,
    ``,
    `\`\`\`bash`,
    `# Linux / macOS`,
    `export CLOUDFLARE_API_TOKEN="your-api-token"`,
    ``,
    `# Windows PowerShell`,
    `$env:CLOUDFLARE_API_TOKEN="your-api-token"`,
    ``,
    `npx wrangler whoami`,
    `\`\`\``,
    ``
  );

  // Conditional Step: D1 Database
  if (bindings.d1Databases.length > 0) {
    lines.push(`## ${stepNum++}. Provision Cloudflare D1 Database`, ``);
    for (const d1 of bindings.d1Databases) {
      lines.push(
        `1. Create the D1 database:`,
        ``,
        `\`\`\`bash`,
        `npx wrangler d1 create ${d1.databaseName}`,
        `\`\`\``,
        ``,
        `2. Copy the returned \`database_id\` and replace \`<REPLACE_WITH_D1_DATABASE_ID>\` inside \`wrangler.jsonc\` (binding: \`${d1.binding}\`).`
      );
      if (hasD1Migrations) {
        lines.push(
          `3. Apply the generated SQL schema migrations:`,
          ``,
          `\`\`\`bash`,
          `# Local development database`,
          `npx wrangler d1 migrations apply ${d1.databaseName} --local`,
          ``,
          `# Remote production database`,
          `npx wrangler d1 migrations apply ${d1.databaseName} --remote`,
          `\`\`\``
        );
      }
      lines.push(``);
    }
  }

  // Conditional Step: Hyperdrive
  if (bindings.hyperdriveConfigs.length > 0) {
    lines.push(`## ${stepNum++}. Configure Cloudflare Hyperdrive`, ``);
    for (const hd of bindings.hyperdriveConfigs) {
      lines.push(
        `1. Create a Hyperdrive config pointing to your PostgreSQL/MySQL database (pass credentials via environment variable, never hardcode them):`,
        ``,
        `\`\`\`bash`,
        `npx wrangler hyperdrive create ${slug}-hyperdrive --connection-string="$HYPERDRIVE_CONNECTION_STRING"`,
        `\`\`\``,
        ``,
        `2. Replace \`<REPLACE_WITH_HYPERDRIVE_CONFIG_ID>\` in \`wrangler.jsonc\` (binding: \`${hd.binding}\`) with the returned Hyperdrive ID.`,
        ``
      );
    }
  }

  // Conditional Step: R2 Object Storage
  if (bindings.r2Buckets.length > 0) {
    lines.push(`## ${stepNum++}. Provision Cloudflare R2 Bucket`, ``);
    lines.push(
      `Make sure R2 is enabled on your Cloudflare account, then create the required bucket(s):`,
      ``,
      `\`\`\`bash`,
      ...bindings.r2Buckets.map(
        (r2) => `npx wrangler r2 bucket create ${r2.bucketName}`
      ),
      `\`\`\``,
      ``
    );
  }

  // Conditional Step: KV Namespace
  if (bindings.kvNamespaces.length > 0) {
    lines.push(`## ${stepNum++}. Provision Cloudflare Workers KV Namespace`, ``);
    for (const kv of bindings.kvNamespaces) {
      lines.push(
        `1. Create the KV namespace:`,
        ``,
        `\`\`\`bash`,
        `npx wrangler kv namespace create ${kv.binding}`,
        `\`\`\``,
        ``,
        `2. Replace \`<REPLACE_WITH_KV_NAMESPACE_ID>\` in \`wrangler.jsonc\` (binding: \`${kv.binding}\`) with the returned namespace ID.`,
        ``
      );
    }
  }

  // Conditional Step: Environment Variables & Secrets
  if (bindings.envVars.length > 0) {
    lines.push(`## ${stepNum++}. Configure Environment Variables & Secrets`, ``);
    lines.push(
      `For **local development**, copy \`.dev.vars.example\` to \`.dev.vars\` and fill in local values (never commit \`.dev.vars\`):`,
      ``,
      `\`\`\`bash`,
      `cp .dev.vars.example .dev.vars`,
      `\`\`\``,
      ``
    );
    if (plainVarKeys.length > 0) {
      lines.push(
        `For **production non-secret variables**, set values under \`"vars"\` in \`wrangler.jsonc\`: ${plainVarKeys
          .map((k) => `\`${k}\``)
          .join(", ")}.`,
        ``
      );
    }
    if (secretKeys.length > 0) {
      lines.push(
        `For **production secrets**, upload each secret securely via Wrangler interactive prompt:`,
        ``,
        `\`\`\`bash`,
        ...secretKeys.map((k) => `npx wrangler secret put ${k}`),
        `\`\`\``,
        ``
      );
    }
  }

  // Conditional Step: public/config.js notice (e.g. PHP sites reading SITE_URL from config.js)
  if (hasPublicConfigJs) {
    lines.push(
      `## ${stepNum++}. Review Static Site Configuration (\`public/config.js\`)`,
      ``,
      `Update \`SITE_URL\` or client settings inside \`public/config.js\` to match your target Workers or custom domain before deploying.`,
      ``
    );
  }

  // Step: Local Development
  lines.push(
    `## ${stepNum++}. Test Locally`,
    ``,
    `\`\`\`bash`,
    `npx wrangler dev`,
    `\`\`\``,
    ``
  );

  // Step: Deploy to Cloudflare Workers
  lines.push(
    `## ${stepNum++}. Validate & Deploy to Cloudflare Workers`,
    ``,
    `\`\`\`bash`,
    `npx wrangler deploy --dry-run`,
    `npx wrangler deploy`,
    `\`\`\``
  );

  if (manualActionCount > 0) {
    lines.push(
      ``,
      `## Post-Migration Checklist`,
      ``,
      `> **Note:** WorkerForge flagged **${manualActionCount}** item(s) requiring review before production cutover. See \`MIGRATION_REPORT.md\` for exact file paths and guidance.`
    );
  }

  return lines.join("\n") + "\n";
}
