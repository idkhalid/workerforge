import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  analyzeProject,
  createMigrationPlan,
  executeMigrationTransformation,
  scanDirectory,
  scanExtractedFiles
} from "@workerforge/core";

const execFileAsync = promisify(execFile);
const thisDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(thisDir, "../..");
const fixturesDir = path.resolve(thisDir, "../fixtures");

async function buildAndLoadWorkerBundle(
  files: Map<string, { content: string; binaryBase64?: string }>
): Promise<{
  tempDir: string;
  worker: {
    fetch(
      request: Request,
      env: Record<string, unknown>,
      ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }
    ): Promise<Response>;
  };
}> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-p5-worker-"));
  for (const [relPath, patch] of files.entries()) {
    const abs = path.join(tempDir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (patch.binaryBase64) {
      await fs.writeFile(abs, Buffer.from(patch.binaryBase64, "base64"));
    } else {
      await fs.writeFile(abs, patch.content, "utf8");
    }
  }

  const wranglerCli = path.join(rootDir, "node_modules/wrangler/bin/wrangler.js");
  const outDir = path.join(tempDir, ".wrangler-out");

  await execFileAsync(
    process.execPath,
    [wranglerCli, "deploy", "--dry-run", "--outdir", outDir],
    {
      cwd: tempDir,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: os.tmpdir(),
        TMP: os.tmpdir(),
        CI: "true",
        WRANGLER_SEND_METRICS: "false"
      },
      timeout: 30000
    }
  );

  const bundleUrl = pathToFileURL(path.join(outDir, "index.js")).href;
  const imported = (await import(bundleUrl)) as {
    default: {
      fetch(
        request: Request,
        env: Record<string, unknown>,
        ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }
      ): Promise<Response>;
    };
  };

  return { tempDir, worker: imported.default };
}

const dummyCtx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined
};

describe("Phase 5 — Deterministic Backend Migration (PHP Native, Node.js, Express, React, Vue, Laravel)", () => {
  it("deterministically compiles php-simple via Tree-sitter PHP AST, passes Wrangler dry-run, and serves accurate HTML & JSON responses", async () => {
    const project = await scanDirectory({
      projectId: "p5_php_simple",
      projectName: "PHP Simple App",
      dirPath: path.join(fixturesDir, "php-simple"),
      config: { mode: "deterministic" }
    });
    const analysis = await analyzeProject(project);
    const plan = await createMigrationPlan(project, analysis);
    const output = await executeMigrationTransformation({ project, analysis, plan });

    expect(output.files.has("src/handlers/index.ts")).toBe(true);
    expect(output.files.has("src/handlers/api/status.ts")).toBe(true);
    expect(output.files.get("src/handlers/index.ts")?.requiresManualReview).toBe(false);

    const { tempDir, worker } = await buildAndLoadWorkerBundle(output.files);
    try {
      // 1. Test GET /?name=Khalid
      const resHome = await worker.fetch(
        new Request("https://edge.example.com/?name=Khalid"),
        {},
        dummyCtx
      );
      expect(resHome.status).toBe(200);
      const html = await resHome.text();
      expect(html).toContain("<h1>Welcome, Khalid!</h1>");
      expect(html).toContain("<p>Method: GET</p>");

      // 2. Test GET / (default guest branch)
      const resGuest = await worker.fetch(
        new Request("https://edge.example.com/"),
        {},
        dummyCtx
      );
      expect(await resGuest.text()).toContain("Hello, Cloudflare Worker guest!");

      // 3. Test POST /api/status.php?topic=cloudflare with form body
      const resApi = await worker.fetch(
        new Request("https://edge.example.com/api/status.php?topic=cloudflare", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "author=Idham"
        }),
        {},
        dummyCtx
      );
      expect(resApi.status).toBe(200);
      expect(resApi.headers.get("X-Powered-By")).toBe("WorkerForge");
      expect(await resApi.json()).toEqual({
        ok: true,
        mode: "write",
        topic: "cloudflare",
        author: "Idham"
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("deterministically compiles node-basic http.createServer via Babel AST, passes Wrangler dry-run, and serves HTTP routes with Workers env bindings", async () => {
    const project = await scanDirectory({
      projectId: "p5_node_basic",
      projectName: "Node Basic Service",
      dirPath: path.join(fixturesDir, "node-basic"),
      config: { mode: "deterministic" }
    });
    const analysis = await analyzeProject(project);
    const plan = await createMigrationPlan(project, analysis);
    const output = await executeMigrationTransformation({ project, analysis, plan });

    expect(output.files.get("src/handlers/server.ts")?.requiresManualReview).toBe(false);
    expect(output.files.has(".dev.vars.example")).toBe(true);

    const { tempDir, worker } = await buildAndLoadWorkerBundle(output.files);
    try {
      const healthRes = await worker.fetch(
        new Request("https://edge.example.com/api/health"),
        { APP_NAME: "workerforge-edge-node" },
        dummyCtx
      );
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        status: "ok",
        service: "workerforge-edge-node"
      });

      const rootRes = await worker.fetch(
        new Request("https://edge.example.com/"),
        { APP_NAME: "workerforge-edge-node" },
        dummyCtx
      );
      expect(await rootRes.text()).toBe("Welcome to workerforge-edge-node");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("deterministically compiles Express.js routes (:params, req.query, req.body, res.status().json()) via Babel AST and passes Wrangler dry-run", async () => {
    const project = scanExtractedFiles({
      projectId: "p5_express",
      projectName: "Express Users API",
      rawFiles: [
        {
          relativePath: "package.json",
          data: Buffer.from(
            JSON.stringify({
              name: "express-users",
              main: "app.js",
              dependencies: { express: "^4.21.0" }
            })
          )
        },
        {
          relativePath: "app.js",
          data: Buffer.from(
            `const express = require("express");
             const app = express();
             app.use(express.json());
             app.get("/users/:id", (req, res) => {
               res.status(200).json({
                 userId: req.params.id,
                 role: req.query.role || "member",
                 stage: process.env.STAGE || "edge"
               });
             });
             app.post("/items", (req, res) => {
               res.status(201).json({ created: true, title: req.body.title });
             });
             app.listen(8080);`
          )
        }
      ],
      config: { mode: "deterministic" }
    });

    expect(project.primaryFramework).toBe("express");
    const analysis = await analyzeProject(project);
    const plan = await createMigrationPlan(project, analysis);
    const output = await executeMigrationTransformation({ project, analysis, plan });

    const { tempDir, worker } = await buildAndLoadWorkerBundle(output.files);
    try {
      const getRes = await worker.fetch(
        new Request("https://edge.example.com/users/42?role=architect"),
        { STAGE: "prod-workers" },
        dummyCtx
      );
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({
        userId: "42",
        role: "architect",
        stage: "prod-workers"
      });

      const postRes = await worker.fetch(
        new Request("https://edge.example.com/items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Cloudflare D1 Guide" })
        }),
        {},
        dummyCtx
      );
      expect(postRes.status).toBe(201);
      expect(await postRes.json()).toEqual({
        created: true,
        title: "Cloudflare D1 Guide"
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("preserves original sources, generates D1 SQL migrations, and reports explicit manual limitations for php-database, php-session, and unsupported-features", async () => {
    // 1. php-database
    const phpDb = await scanDirectory({
      projectId: "p5_php_db",
      projectName: "PHP Catalog DB",
      dirPath: path.join(fixturesDir, "php-database"),
      config: { mode: "deterministic" }
    });
    const dbAnalysis = await analyzeProject(phpDb);
    const dbPlan = await createMigrationPlan(phpDb, dbAnalysis);
    const dbOut = await executeMigrationTransformation({
      project: phpDb,
      analysis: dbAnalysis,
      plan: dbPlan
    });

    expect(dbOut.files.has("migrations/0001_schema.sql")).toBe(true);
    expect(dbOut.files.get("migrations/0001_schema.sql")?.content).toContain(
      "INTEGER PRIMARY KEY AUTOINCREMENT"
    );
    expect(dbOut.files.get("src/handlers/products.ts")?.requiresManualReview).toBe(true);
    expect(dbOut.files.has("original-source/products.php")).toBe(true);
    expect(dbOut.files.get("wrangler.jsonc")?.content).toContain(
      "<REPLACE_WITH_D1_DATABASE_ID>"
    );

    // 2. php-session
    const phpSess = await scanDirectory({
      projectId: "p5_php_sess",
      projectName: "PHP Session App",
      dirPath: path.join(fixturesDir, "php-session"),
      config: { mode: "deterministic" }
    });
    const sessAnalysis = await analyzeProject(phpSess);
    const sessPlan = await createMigrationPlan(phpSess, sessAnalysis);
    const sessOut = await executeMigrationTransformation({
      project: phpSess,
      analysis: sessAnalysis,
      plan: sessPlan
    });
    expect(sessOut.files.get("src/handlers/login.ts")?.requiresManualReview).toBe(true);
    expect(sessOut.files.get("src/handlers/upload.ts")?.requiresManualReview).toBe(true);
    expect(sessOut.files.has("original-source/login.php")).toBe(true);
    expect(sessOut.files.get("wrangler.jsonc")?.content).toContain("r2_buckets");

    // 3. unsupported-features
    const unsup = await scanDirectory({
      projectId: "p5_unsup",
      projectName: "Unsupported Daemon",
      dirPath: path.join(fixturesDir, "unsupported-features"),
      config: { mode: "deterministic" }
    });
    const unsupAnalysis = await analyzeProject(unsup);
    const unsupPlan = await createMigrationPlan(unsup, unsupAnalysis);
    const unsupOut = await executeMigrationTransformation({
      project: unsup,
      analysis: unsupAnalysis,
      plan: unsupPlan
    });
    expect(unsupOut.files.get("src/handlers/daemon.ts")?.requiresManualReview).toBe(true);
    expect(unsupOut.files.has("original-source/daemon.js")).toBe(true);
    expect(unsupOut.files.get("MIGRATION_REPORT.md")?.content).toContain("child_process");

    // 4. React SPA & Laravel adapter boundary tests
    const reactProj = scanExtractedFiles({
      projectId: "p5_react",
      projectName: "React Dashboard",
      rawFiles: [
        {
          relativePath: "package.json",
          data: Buffer.from(JSON.stringify({ dependencies: { react: "^19.0.0" } }))
        },
        {
          relativePath: "src/App.tsx",
          data: Buffer.from(`export function App() { return <h1>Hello Edge</h1>; }`)
        }
      ]
    });
    expect(reactProj.primaryFramework).toBe("react");
    const reactAnalysis = await analyzeProject(reactProj);
    const reactPlan = await createMigrationPlan(reactProj, reactAnalysis);
    const reactOut = await executeMigrationTransformation({
      project: reactProj,
      analysis: reactAnalysis,
      plan: reactPlan
    });
    expect(reactOut.files.get("wrangler.jsonc")?.content).toContain(
      '"not_found_handling": "single-page-application"'
    );
  });
});
