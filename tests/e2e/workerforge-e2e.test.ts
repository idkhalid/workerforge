import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfig, resetConfigCache } from "@workerforge/config";
import { AIOrchestratorService, MockAIProvider } from "@workerforge/ai";
import { createZipArchive, extractZipSafely } from "@workerforge/core";
import { createDatabaseConnection } from "@workerforge/database";
import { LocalObjectStorage } from "@workerforge/storage";
import { LocalAsyncJobQueue } from "@workerforge/worker";
import { buildApiServer, type ApiServerContext } from "@workerforge/api";

const execFileAsync = promisify(execFile);
const thisDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(thisDir, "../..");
const fixturesDir = path.resolve(thisDir, "../fixtures");
const wranglerCli = path.join(rootDir, "node_modules/wrangler/bin/wrangler.js");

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

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not allocate free TCP port")));
      }
    });
    srv.on("error", reject);
  });
}

async function zipFixtureDirectory(fixtureName: string): Promise<Buffer> {
  const dir = path.join(fixturesDir, fixtureName);
  const entries: Record<string, Buffer> = {};

  async function walk(current: string): Promise<void> {
    const list = await fs.readdir(current, { withFileTypes: true });
    for (const item of list) {
      const abs = path.join(current, item.name);
      if (item.isDirectory()) {
        await walk(abs);
      } else if (item.isFile()) {
        const rel = path.relative(dir, abs).replace(/\\/g, "/");
        entries[rel] = await fs.readFile(abs);
      }
    }
  }

  await walk(dir);
  return createZipArchive(entries);
}

async function extractExportedZipToTemp(zipBuffer: Buffer): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-e2e-exported-"));
  const extracted = extractZipSafely(zipBuffer);
  for (const entry of extracted) {
    const abs = path.join(tempDir, entry.relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, entry.data);
  }
  return tempDir;
}

async function startWranglerDevServer(projectDir: string): Promise<{
  baseUrl: string;
  stop: () => Promise<void>;
}> {
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const child: ChildProcess = spawn(
    process.execPath,
    [
      wranglerCli,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--show-interactive-dev-session=false",
      "--log-level",
      "error"
    ],
    {
      cwd: projectDir,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        ComSpec: process.env.ComSpec,
        TEMP: os.tmpdir(),
        TMP: os.tmpdir(),
        HOME: os.tmpdir(),
        USERPROFILE: os.tmpdir(),
        CI: "true",
        WRANGLER_SEND_METRICS: "false"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  let stderrBuf = "";
  child.stderr?.on("data", (chunk) => {
    stderrBuf += String(chunk);
  });

  // Poll until workerd accepts HTTP connections on 127.0.0.1:port
  const deadline = Date.now() + 25_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`wrangler dev exited prematurely (${child.exitCode}): ${stderrBuf}`);
    }
    try {
      const probe = await fetch(baseUrl, { signal: AbortSignal.timeout(1000) });
      if (probe.status > 0) {
        ready = true;
        break;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
  };

  if (!ready) {
    await stop();
    throw new Error(`Timed out waiting for wrangler dev on ${baseUrl}. Stderr: ${stderrBuf}`);
  }

  return { baseUrl, stop };
}

describe("Phase 7 — End-to-End Migration Workflows (Deterministic Non-AI & Mocked AI-Assisted + Live Wrangler Runtime)", () => {
  let tempStorageDir: string;
  let serverCtx: ApiServerContext | null = null;

  beforeEach(async () => {
    resetConfigCache();
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-e2e-storage-"));
  });

  afterEach(async () => {
    if (serverCtx) {
      await serverCtx.close();
      serverCtx = null;
    }
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("executes the complete Non-AI Deterministic E2E workflow (Import -> Analyze -> Plan -> Transform -> Validate -> Export ZIP -> Run with Wrangler dev)", async () => {
    const cfg = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "pglite://memory",
      STORAGE_DRIVER: "local",
      STORAGE_LOCAL_DIR: tempStorageDir,
      QUEUE_DRIVER: "local",
      AI_ENABLED: "false",
      AI_API_KEY: ""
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

    const auth = await serverCtx.app.inject({
      method: "POST",
      url: "/api/auth/dev-session"
    });
    const token = auth.json().token as string;

    // 1. Create & Import php-simple ZIP
    const createRes = await serverCtx.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "E2E Deterministic PHP App" }
    });
    const projectId = createRes.json().project.id as string;

    const phpZip = await zipFixtureDirectory("php-simple");
    const boundary = "----WorkerForgeE2EDetBoundary";
    const upRes = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/upload`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      payload: buildMultipartPayload(boundary, "php-simple.zip", phpZip)
    });
    expect(upRes.statusCode).toBe(200);

    // 2. Analyze Project & Inspect Plan
    const anlTrigger = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/analyze`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(anlTrigger.statusCode).toBe(202);
    await queue.waitForIdle();

    const anlGet = await serverCtx.app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/analysis`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(anlGet.statusCode).toBe(200);
    expect(anlGet.json().analysis.status).toBe("completed");
    expect(anlGet.json().previewPlan.mode).toBe("deterministic");

    // 3. Execute Deterministic Migration (zero AI)
    const migTrigger = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/migrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: "deterministic" }
    });
    expect(migTrigger.statusCode).toBe(202);
    const migrationId = migTrigger.json().migrationId as string;

    await queue.waitForIdle();

    // 4. Verify Validation, Logs, and Diffs
    const migGet = await serverCtx.app.inject({
      method: "GET",
      url: `/api/migrations/${migrationId}`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(migGet.statusCode).toBe(200);
    const migBody = migGet.json();
    expect(migBody.migration.status).toBe("completed");
    expect(migBody.migration.validationResult.valid).toBe(true);
    expect(migBody.migration.validationResult.wranglerDryRunPassed).toBe(true);
    expect(migBody.migration.validationResult.runtimeCheckPassed).toBe(true);
    expect(migBody.exportArtifact.fileName).toBe(
      "e2e-deterministic-php-app-cloudflare-worker.zip"
    );

    const logsGet = await serverCtx.app.inject({
      method: "GET",
      url: `/api/migrations/${migrationId}/logs`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(logsGet.statusCode).toBe(200);
    expect(logsGet.json().logs.length).toBeGreaterThan(0);

    const diffGet = await serverCtx.app.inject({
      method: "GET",
      url: `/api/migrations/${migrationId}/diff`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(diffGet.statusCode).toBe(200);
    expect(
      diffGet
        .json()
        .diffs.some(
          (d: { targetFile: string }) => d.targetFile === "src/handlers/index.ts"
        )
    ).toBe(true);

    // 5. Re-validate via POST /api/migrations/:id/validate & Export ZIP
    const revalRes = await serverCtx.app.inject({
      method: "POST",
      url: `/api/migrations/${migrationId}/validate`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(revalRes.statusCode).toBe(202);
    await queue.waitForIdle();

    const exportRes = await serverCtx.app.inject({
      method: "GET",
      url: `/api/migrations/${migrationId}/export`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers["content-type"]).toContain("application/zip");

    // 6. Run exported ZIP project live using Wrangler (`wrangler dev --local`)!
    const exportedDir = await extractExportedZipToTemp(exportRes.rawPayload);
    const server = await startWranglerDevServer(exportedDir);
    try {
      const liveHtmlRes = await fetch(`${server.baseUrl}/?name=CloudflareEdge`);
      expect(liveHtmlRes.status).toBe(200);
      const htmlText = await liveHtmlRes.text();
      expect(htmlText).toContain("<h1>Welcome, CloudflareEdge!</h1>");

      const liveApiRes = await fetch(`${server.baseUrl}/api/status?topic=wrangler`);
      expect(liveApiRes.status).toBe(200);
      expect(await liveApiRes.json()).toEqual({
        ok: true,
        mode: "read",
        topic: "wrangler"
      });
    } finally {
      await server.stop();
      await fs.rm(exportedDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("executes the complete AI-Assisted E2E workflow with mocked AI provider + local D1 SQLite execution in Wrangler dev", async () => {
    const mockProvider = new MockAIProvider({
      available: true,
      responder: async (task) => ({
        targetFile: task.targetFile,
        transformedCode: [
          `import type { Env, ExecutionContext } from "../lib/env.js";`,
          `export async function handle(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {`,
          `  const url = new URL(request.url);`,
          `  const category = url.searchParams.get("category") ?? "";`,
          `  const { results } = await env.DB.prepare("SELECT id, sku, title, price_cents FROM products WHERE sku LIKE ?1").bind(category + "%").all();`,
          `  return new Response(JSON.stringify({ items: results }), {`,
          `    status: 200,`,
          `    headers: { "Content-Type": "application/json; charset=utf-8" }`,
          `  });`,
          `}`
        ].join("\n"),
        explanation: "Migrated PHP PDO product query to Cloudflare D1 binding env.DB",
        unresolvedBehaviors: [],
        complete: true
      })
    });

    const aiOrchestrator = new AIOrchestratorService({
      provider: mockProvider,
      enabled: true,
      maxRetries: 1
    });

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
      queue,
      aiServiceOverride: aiOrchestrator
    });

    const auth = await serverCtx.app.inject({
      method: "POST",
      url: "/api/auth/dev-session"
    });
    const token = auth.json().token as string;

    // 1. Create & Import php-database ZIP
    const createRes = await serverCtx.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "E2E AI Catalog D1" }
    });
    const projectId = createRes.json().project.id as string;

    const dbZip = await zipFixtureDirectory("php-database");
    const boundary = "----WorkerForgeE2EAIBoundary";
    await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/upload`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      payload: buildMultipartPayload(boundary, "php-database.zip", dbZip)
    });

    // 2. Execute AI-Assisted Migration
    const migTrigger = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/migrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        mode: "ai_assisted",
        ai: { enabled: true, provider: "mock-ai", model: "mock-v1" }
      }
    });
    expect(migTrigger.statusCode).toBe(202);
    const migrationId = migTrigger.json().migrationId as string;

    await queue.waitForIdle();

    // 3. Verify Migration Status, Validation, Diff, and AI Token Usage Ledger
    const migGet = await serverCtx.app.inject({
      method: "GET",
      url: `/api/migrations/${migrationId}`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(migGet.statusCode).toBe(200);
    // D1 dialect conversion emits schema review warnings -> completed_with_warnings with valid Wrangler build
    expect(migGet.json().migration.status).toBe("completed_with_warnings");
    expect(migGet.json().migration.validationResult.valid).toBe(true);

    const usageGet = await serverCtx.app.inject({
      method: "GET",
      url: "/api/settings/ai/usage",
      headers: { authorization: `Bearer ${token}` }
    });
    expect(usageGet.statusCode).toBe(200);
    expect(usageGet.json().totals.succeeded).toBe(1);
    expect(usageGet.json().totals.totalTokens).toBeGreaterThan(0);

    // 4. Export ZIP & Run live against local Cloudflare D1 SQLite via Wrangler!
    const exportRes = await serverCtx.app.inject({
      method: "GET",
      url: `/api/migrations/${migrationId}/export`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(exportRes.statusCode).toBe(200);

    const exportedDir = await extractExportedZipToTemp(exportRes.rawPayload);
    let stopServer: (() => Promise<void>) | null = null;
    try {
      // Apply the deterministically generated D1 SQL migration + seed 1 product locally via wrangler d1 execute --local!
      await execFileAsync(
        process.execPath,
        [
          wranglerCli,
          "d1",
          "execute",
          "e2e-ai-catalog-d1-db",
          "--local",
          "--file",
          "migrations/0001_schema.sql"
        ],
        {
          cwd: exportedDir,
          timeout: 25_000
        }
      );

      await execFileAsync(
        process.execPath,
        [
          wranglerCli,
          "d1",
          "execute",
          "e2e-ai-catalog-d1-db",
          "--local",
          "--command",
          "INSERT INTO products (sku, title, price_cents) VALUES ('EDGE-100', 'Cloudflare Worker Mug', 1900);"
        ],
        {
          cwd: exportedDir,
          timeout: 25_000
        }
      );

      const server = await startWranglerDevServer(exportedDir);
      stopServer = server.stop;

      const prodRes = await fetch(`${server.baseUrl}/products?category=EDGE-`);
      expect(prodRes.status).toBe(200);
      const prodJson = (await prodRes.json()) as {
        items: Array<{ sku: string; title: string; price_cents: number }>;
      };
      expect(prodJson.items).toHaveLength(1);
      expect(prodJson.items[0]).toMatchObject({
        sku: "EDGE-100",
        title: "Cloudflare Worker Mug",
        price_cents: 1900
      });
    } finally {
      if (stopServer) await stopServer();
      await fs.rm(exportedDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
