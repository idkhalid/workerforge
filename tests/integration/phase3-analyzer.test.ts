import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resetConfigCache } from "@workerforge/config";
import {
  analyzeCssSource,
  analyzeHtmlSource,
  analyzeJsOrTsSource,
  analyzePhpSource,
  analyzeSqlSource,
  analyzeTypeScriptSource,
  rewriteCssAssetUrls,
  rewriteHtmlUrls
} from "@workerforge/parsers";
import {
  analyzeProject,
  createMigrationPlan,
  createZipArchive,
  scanDirectory
} from "@workerforge/core";
import { createDatabaseConnection } from "@workerforge/database";
import { LocalObjectStorage } from "@workerforge/storage";
import { LocalAsyncJobQueue } from "@workerforge/worker";
import { buildApiServer, type ApiServerContext } from "@workerforge/api";

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(thisDir, "../fixtures");

function buildMultipartPayload(boundary: string, filename: string, content: Buffer): Buffer {
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/zip\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return Buffer.concat([head, content, tail]);
}

describe("Phase 3 — AST Parsers, Compatibility Analyzer & Migration Planner", () => {
  let tempStorageDir: string;
  let serverCtx: ApiServerContext | null = null;

  beforeEach(async () => {
    resetConfigCache();
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-p3-storage-"));
  });

  afterEach(async () => {
    if (serverCtx) {
      await serverCtx.close();
      serverCtx = null;
    }
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("parses JS, TS, PHP (Tree-sitter), HTML (parse5), CSS (PostCSS), and SQL ASTs accurately", async () => {
    // 1. Babel JS + Express route AST extraction
    const jsAst = analyzeJsOrTsSource(
      `import express from "express";
       const app = express();
       app.get("/api/items", (req, res) => res.json({ env: process.env.API_STAGE }));`,
      "app.js"
    );
    expect(jsAst.syntaxValid).toBe(true);
    expect(jsAst.detectedRoutes).toEqual([
      { method: "GET", path: "/api/items", framework: "express", line: 3 }
    ]);
    expect(jsAst.envVarsReferenced).toEqual(["API_STAGE"]);

    // 2. Babel TypeScript AST extraction
    const tsAst = analyzeTypeScriptSource(
      `export interface Env { DB: unknown; }
       export default { async fetch(req: Request, env: Env) { return new Response("ok"); } };`,
      "src/index.ts"
    );
    expect(tsAst.syntaxValid).toBe(true);
    expect(tsAst.typeDeclarations).toEqual(["Env"]);
    expect(tsAst.usesWorkersFetchExport).toBe(true);

    // 3. Tree-sitter PHP AST extraction
    const phpAst = await analyzePhpSource(
      `<?php
       namespace App\\Http;
       function greet($u) { return "Hi " . $u; }
       $id = $_GET["id"];
       header("Content-Type: application/json");
       echo json_encode(["greeting" => greet($id)]);`,
      "greet.php"
    );
    expect(phpAst.syntaxValid).toBe(true);
    expect(phpAst.namespaces).toEqual(["App\\Http"]);
    expect(phpAst.functions).toEqual(["greet"]);
    expect(phpAst.superglobals[0]?.superglobal).toBe("$_GET");
    expect(phpAst.superglobals[0]?.key).toBe("id");
    expect(phpAst.deterministicConvertible).toBe(true);

    // 4. parse5 HTML AST & rewriter
    const htmlAst = analyzeHtmlSource(
      `<html><head><title>Demo</title><link rel="stylesheet" href="./style.css"></head>
       <body><form action="/login.php" method="post"></form></body></html>`,
      "index.html"
    );
    expect(htmlAst.title).toBe("Demo");
    expect(htmlAst.phpTargetLinks).toHaveLength(1);
    const rewrittenHtml = rewriteHtmlUrls(
      `<a href="/api/status.php">Check</a>`,
      ({ value }) => value.replace(/\.php$/i, "")
    );
    expect(rewrittenHtml).toContain('href="/api/status"');

    // 5. PostCSS AST & URL rewriter
    const cssAst = analyzeCssSource(
      `:root { --accent: #f6821f; } .box { background: url(../img/bg.png); }`,
      "css/main.css"
    );
    expect(cssAst.syntaxValid).toBe(true);
    expect(cssAst.customProperties).toEqual(["--accent"]);
    expect(cssAst.urlReferences[0]?.url).toBe("../img/bg.png");
    const rewrittenCss = rewriteCssAssetUrls(
      `.box { background: url(../img/bg.png); }`,
      "css/main.css",
      (u) => u.replace("../img/", "/assets/img/")
    );
    expect(rewrittenCss).toContain('url("/assets/img/bg.png")');

    // 6. SQL AST & D1 migration DDL conversion
    const sqlAst = analyzeSqlSource(
      `CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(120) NOT NULL) ENGINE=InnoDB;`,
      "schema.sql"
    );
    expect(sqlAst.detectedDialect).toBe("mysql");
    expect(sqlAst.tables).toEqual(["users"]);
    expect(sqlAst.d1CompatibleSql).toContain("INTEGER PRIMARY KEY AUTOINCREMENT");
    expect(sqlAst.d1CompatibleSql).not.toContain("ENGINE=InnoDB");
  });

  it("analyzes compatibility and generates deterministic & AI-assisted plans across fixtures without invented percentages", async () => {
    // static-html: 100% compatible, staticAssets binding only
    const staticCtx = await scanDirectory({
      projectId: "p_static",
      projectName: "Static Docs",
      dirPath: path.join(fixturesDir, "static-html")
    });
    const staticAnalysis = await analyzeProject(staticCtx);
    expect(staticAnalysis.issueCounts.unsupported).toBe(0);
    expect("compatibilityPercentage" in staticAnalysis).toBe(false);
    const staticPlan = await createMigrationPlan(staticCtx, staticAnalysis);
    expect(staticPlan.bindings.staticAssets).toBe(true);
    expect(staticPlan.bindings.d1Databases).toHaveLength(0);

    // php-simple: deterministic PHP conversion
    const phpSimpleCtx = await scanDirectory({
      projectId: "p_php_simple",
      projectName: "PHP Simple",
      dirPath: path.join(fixturesDir, "php-simple")
    });
    const phpSimpleAnalysis = await analyzeProject(phpSimpleCtx);
    expect(phpSimpleAnalysis.issueCounts.unsupported).toBe(0);
    const phpSimplePlan = await createMigrationPlan(phpSimpleCtx, phpSimpleAnalysis);
    expect(
      phpSimplePlan.tasks.filter((t) => t.sourceFile?.endsWith(".php")).every(
        (t) => t.strategy === "deterministic"
      )
    ).toBe(true);

    // php-database: manual_review in deterministic mode vs ai_semantic in ai_assisted mode + D1 binding
    const phpDbDetCtx = await scanDirectory({
      projectId: "p_php_db",
      projectName: "PHP Shop",
      dirPath: path.join(fixturesDir, "php-database"),
      config: { mode: "deterministic" }
    });
    const phpDbAnalysis = await analyzeProject(phpDbDetCtx);
    expect(phpDbAnalysis.databaseMappings).toHaveLength(1);
    expect(phpDbAnalysis.databaseMappings[0]?.targetService).toBe("d1");
    expect(phpDbAnalysis.databaseMappings[0]?.detectedTables).toContain("products");

    const phpDbDetPlan = await createMigrationPlan(phpDbDetCtx, phpDbAnalysis);
    expect(phpDbDetPlan.bindings.d1Databases).toHaveLength(1);
    expect(
      phpDbDetPlan.tasks.find((t) => t.sourceFile === "products.php")?.strategy
    ).toBe("manual_review");

    const phpDbAiCtx = {
      ...phpDbDetCtx,
      config: { mode: "ai_assisted" as const, ai: { enabled: true } }
    };
    const phpDbAiPlan = await createMigrationPlan(phpDbAiCtx, phpDbAnalysis);
    expect(
      phpDbAiPlan.tasks.find((t) => t.sourceFile === "products.php")?.strategy
    ).toBe("ai_semantic");

    // php-session: session & R2 storage mappings
    const phpSessCtx = await scanDirectory({
      projectId: "p_php_sess",
      projectName: "PHP Session Upload",
      dirPath: path.join(fixturesDir, "php-session")
    });
    const phpSessAnalysis = await analyzeProject(phpSessCtx);
    expect(
      phpSessAnalysis.storageMappings.map((m) => m.targetService)
    ).toEqual(expect.arrayContaining(["r2", "durable_objects"]));

    // unsupported-features: flags child_process, net, fs, puppeteer, sqlite3 as unsupported
    const unsupCtx = await scanDirectory({
      projectId: "p_unsup",
      projectName: "Legacy Daemon",
      dirPath: path.join(fixturesDir, "unsupported-features")
    });
    const unsupAnalysis = await analyzeProject(unsupCtx);
    expect(unsupAnalysis.issueCounts.unsupported).toBeGreaterThanOrEqual(5);
    const unsupPlan = await createMigrationPlan(unsupCtx, unsupAnalysis);
    expect(
      unsupPlan.tasks.find((t) => t.sourceFile === "daemon.js")?.strategy
    ).toBe("manual_review");
  });

  it("executes asynchronous project analysis via POST /api/projects/:id/analyze and serves GET /api/projects/:id/analysis", async () => {
    const cfg = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "pglite://memory",
      STORAGE_DRIVER: "local",
      STORAGE_LOCAL_DIR: tempStorageDir,
      QUEUE_DRIVER: "local"
    });
    const dbConnection = await createDatabaseConnection("pglite://memory");
    const storage = new LocalObjectStorage(tempStorageDir);
    const queue = new LocalAsyncJobQueue();

    serverCtx = await buildApiServer({
      config: cfg,
      dbConnection,
      storage,
      queue
    });

    const authRes = await serverCtx.app.inject({
      method: "POST",
      url: "/api/auth/dev-session"
    });
    const token = authRes.json().token as string;

    const projRes = await serverCtx.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "Node Basic API Test" }
    });
    const projectId = projRes.json().project.id as string;

    const zipBytes = createZipArchive({
      "package.json": await fs.readFile(
        path.join(fixturesDir, "node-basic/package.json"),
        "utf8"
      ),
      "server.js": await fs.readFile(
        path.join(fixturesDir, "node-basic/server.js"),
        "utf8"
      )
    });

    const boundary = "----WorkerForgeAnalyzeBoundary";
    await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/upload`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      payload: buildMultipartPayload(boundary, "node-basic.zip", zipBytes)
    });

    const triggerRes = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/analyze`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(triggerRes.statusCode).toBe(202);

    await queue.waitForIdle();

    const getRes = await serverCtx.app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/analysis`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json();
    expect(body.analysis.status).toBe("completed");
    expect(body.analysis.primaryFramework).toBe("node");
    expect(body.analysis.routes.map((r: { path: string }) => r.path)).toEqual(
      expect.arrayContaining(["/api/health", "/"])
    );
    expect(body.previewPlan.bindings.envVars).toContain("APP_NAME");
  });
});
