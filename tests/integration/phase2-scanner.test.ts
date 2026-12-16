import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resetConfigCache } from "@workerforge/config";
import { SecurityViolationError } from "@workerforge/shared";
import {
  createZipArchive,
  extractZipSafely,
  parseGithubRepoUrl,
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

describe("Phase 2 — Import & Scanner", () => {
  let tempStorageDir: string;
  let serverCtx: ApiServerContext | null = null;

  beforeEach(async () => {
    resetConfigCache();
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-p2-storage-"));
  });

  afterEach(async () => {
    if (serverCtx) {
      await serverCtx.close();
      serverCtx = null;
    }
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("extracts valid ZIP archives, unwraps GitHub top-level wrapper folder, and blocks traversal & ZIP bombs", () => {
    const validZip = createZipArchive({
      "my-repo-main/index.html": "<h1>Hello</h1>",
      "my-repo-main/css/style.css": "body { margin: 0; }",
      "my-repo-main/node_modules/pkg/index.js": "ignored"
    });
    const extracted = extractZipSafely(validZip);
    expect(extracted.map((f) => f.relativePath)).toEqual([
      "css/style.css",
      "index.html"
    ]);

    // Craft a real ZIP archive with Central Directory + Local Header path traversal ('../../../etc/passwd_x')
    const placeholder = "AA_placeholder_passwd"; // 21 bytes
    const malicious = "../../../etc/passwd_x"; // 21 bytes
    const maliciousZip = Buffer.from(
      createZipArchive({
        [placeholder]: "root:x:0:0"
      })
    );
    let idx = maliciousZip.indexOf(placeholder);
    while (idx !== -1) {
      maliciousZip.write(malicious, idx, "utf8");
      idx = maliciousZip.indexOf(placeholder, idx + 1);
    }
    expect(() => extractZipSafely(maliciousZip)).toThrow(SecurityViolationError);

    // Compression ratio / size bomb guard
    const highlyCompressibleZeros = new Uint8Array(500_000); // 500 KB of 0x00 compresses to ~500 bytes (~1000:1 ratio)
    const bombZip = createZipArchive({
      "payload.bin": highlyCompressibleZeros
    });
    expect(() =>
      extractZipSafely(bombZip, {
        maxFiles: 10,
        maxTotalUncompressedBytes: 10_000_000,
        maxCompressionRatio: 50
      })
    ).toThrow(SecurityViolationError);
  });

  it("validates GitHub URLs strictly against SSRF and non-GitHub hosts", () => {
    expect(
      parseGithubRepoUrl("https://github.com/cloudflare/workers-sdk.git", "main")
    ).toEqual({
      owner: "cloudflare",
      repo: "workers-sdk",
      branch: "main"
    });
    expect(() => parseGithubRepoUrl("http://169.254.169.254/latest/meta-data")).toThrow(
      SecurityViolationError
    );
    expect(() => parseGithubRepoUrl("https://evil.example.com/owner/repo")).toThrow(
      SecurityViolationError
    );
  });

  it("correctly detects languages, frameworks, entrypoints, and dependencies across all 7 fixture projects", async () => {
    const staticCtx = await scanDirectory({
      projectId: "p_static",
      projectName: "static-html",
      dirPath: path.join(fixturesDir, "static-html")
    });
    expect(staticCtx.primaryFramework).toBe("static");
    expect(staticCtx.languages.html).toBe(3);
    expect(staticCtx.languages.css).toBe(1);
    expect(staticCtx.entrypoints).toContain("index.html");

    const vanillaCtx = await scanDirectory({
      projectId: "p_vanilla",
      projectName: "vanilla-js",
      dirPath: path.join(fixturesDir, "vanilla-js")
    });
    expect(vanillaCtx.primaryFramework).toBe("vanilla-js");
    expect(vanillaCtx.languages.javascript).toBe(2);

    const phpSimpleCtx = await scanDirectory({
      projectId: "p_php_simple",
      projectName: "php-simple",
      dirPath: path.join(fixturesDir, "php-simple")
    });
    expect(phpSimpleCtx.primaryFramework).toBe("php-native");
    expect(phpSimpleCtx.languages.php).toBe(2);
    expect(phpSimpleCtx.entrypoints).toContain("index.php");

    const phpDbCtx = await scanDirectory({
      projectId: "p_php_db",
      projectName: "php-database",
      dirPath: path.join(fixturesDir, "php-database")
    });
    expect(phpDbCtx.primaryFramework).toBe("php-native");
    expect(phpDbCtx.languages.sql).toBe(1);

    const phpSessionCtx = await scanDirectory({
      projectId: "p_php_sess",
      projectName: "php-session",
      dirPath: path.join(fixturesDir, "php-session")
    });
    expect(phpSessionCtx.primaryFramework).toBe("php-native");

    const nodeCtx = await scanDirectory({
      projectId: "p_node",
      projectName: "node-basic",
      dirPath: path.join(fixturesDir, "node-basic")
    });
    expect(nodeCtx.primaryFramework).toBe("node");
    expect(nodeCtx.entrypoints).toContain("server.js");
    expect(nodeCtx.dependencies.find((d) => d.name === "dotenv")?.workersCompatible).toBe(
      "requires_replacement"
    );

    const unsupportedCtx = await scanDirectory({
      projectId: "p_unsup",
      projectName: "unsupported-features",
      dirPath: path.join(fixturesDir, "unsupported-features")
    });
    expect(unsupportedCtx.primaryFramework).toBe("node");
    expect(
      unsupportedCtx.dependencies.find((d) => d.name === "puppeteer")?.workersCompatible
    ).toBe("unsupported");
    expect(
      unsupportedCtx.dependencies.find((d) => d.name === "sqlite3")?.workersCompatible
    ).toBe("unsupported");
  });

  it("imports projects via ZIP upload and GitHub API routes and persists files in ObjectStorage", async () => {
    const zipBytes = createZipArchive({
      "repo-head/index.php": "<?php echo 'Hello';",
      "repo-head/assets/style.css": "body { color: #fff; }"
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
    queue.registerHandler(async () => undefined);

    const mockGithubFetch: typeof fetch = async () =>
      new Response(zipBytes, {
        status: 200,
        headers: { "Content-Type": "application/zip" }
      });

    serverCtx = await buildApiServer({
      config: cfg,
      dbConnection,
      storage,
      queue,
      githubFetchImpl: mockGithubFetch
    });

    const authRes = await serverCtx.app.inject({
      method: "POST",
      url: "/api/auth/dev-session"
    });
    const token = authRes.json().token as string;

    // 1. Test ZIP Upload
    const p1 = await serverCtx.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "ZIP PHP Import" }
    });
    const p1Id = p1.json().project.id as string;

    const boundary = "----WorkerForgeTestBoundary9912";
    const multipartBody = buildMultipartPayload(boundary, "site.zip", zipBytes);
    const uploadRes = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${p1Id}/upload`,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      payload: multipartBody
    });

    expect(uploadRes.statusCode).toBe(200);
    expect(uploadRes.json().project.status).toBe("imported");
    expect(uploadRes.json().scanSummary.primaryFramework).toBe("php-native");
    expect(uploadRes.json().scanSummary.fileCount).toBe(2);

    const filesRes = await serverCtx.app.inject({
      method: "GET",
      url: `/api/projects/${p1Id}/files`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(filesRes.statusCode).toBe(200);
    expect(filesRes.json().files).toHaveLength(2);
    expect(
      await storage.getObjectText(`projects/${p1Id}/source/index.php`)
    ).toContain("Hello");

    // 2. Test GitHub Import
    const p2 = await serverCtx.app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "GitHub PHP Import" }
    });
    const p2Id = p2.json().project.id as string;

    const ghRes = await serverCtx.app.inject({
      method: "POST",
      url: `/api/projects/${p2Id}/github`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        repoUrl: "https://github.com/example/php-starter",
        branch: "main"
      }
    });
    expect(ghRes.statusCode).toBe(200);
    expect(ghRes.json().project.sourceType).toBe("github");
    expect(ghRes.json().scanSummary.primaryFramework).toBe("php-native");
  });
});
