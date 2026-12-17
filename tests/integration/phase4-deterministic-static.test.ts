import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  analyzeProject,
  createMigrationPlan,
  executeMigrationTransformation,
  scanDirectory
} from "@workerforge/core";

const execFileAsync = promisify(execFile);
const thisDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(thisDir, "../..");
const fixturesDir = path.resolve(thisDir, "../fixtures");

async function writeGeneratedProjectToTemp(
  files: Map<string, { content: string; binaryBase64?: string }>
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-p4-worker-"));
  for (const [relPath, patch] of files.entries()) {
    const abs = path.join(dir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (patch.binaryBase64) {
      await fs.writeFile(abs, Buffer.from(patch.binaryBase64, "base64"));
    } else {
      await fs.writeFile(abs, patch.content, "utf8");
    }
  }
  return dir;
}

async function runWranglerDryRun(projectDir: string): Promise<{ stdout: string; stderr: string }> {
  const wranglerCli = path.join(rootDir, "node_modules/wrangler/bin/wrangler.js");
  const outDir = path.join(projectDir, ".wrangler-dry-run");
  return execFileAsync(
    process.execPath,
    [wranglerCli, "deploy", "--dry-run", "--outdir", outDir],
    {
      cwd: projectDir,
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
}

describe("Phase 4 — Deterministic Non-AI Static & Vanilla JS Migration", () => {
  it("converts static-html project deterministically without AI and passes Wrangler dry-run build", async () => {
    const project = await scanDirectory({
      projectId: "p4_static",
      projectName: "Acme Static Site",
      dirPath: path.join(fixturesDir, "static-html"),
      config: { mode: "deterministic" }
    });
    const analysis = await analyzeProject(project);
    const plan = await createMigrationPlan(project, analysis);
    const output = await executeMigrationTransformation({
      project,
      analysis,
      plan
    });

    expect(output.files.has("src/index.ts")).toBe(true);
    expect(output.files.has("wrangler.jsonc")).toBe(true);
    expect(output.files.has("public/index.html")).toBe(true);
    expect(output.files.has("public/about.html")).toBe(true);
    expect(output.files.has("public/404.html")).toBe(true);
    expect(output.files.has("public/css/styles.css")).toBe(true);
    expect(output.files.has("public/assets/logo.svg")).toBe(true);
    expect(output.files.has("MIGRATION_REPORT.md")).toBe(true);
    expect(output.files.has("src/router/index.ts")).toBe(false); // Only generate needed components!

    const wranglerConfig = output.files.get("wrangler.jsonc")!.content;
    expect(wranglerConfig).toContain('"not_found_handling": "404-page"');
    expect(wranglerConfig).not.toContain("d1_databases");

    const readme = output.files.get("README.md")!.content;
    expect(readme).toContain("npx wrangler login");
    expect(readme).toContain("CLOUDFLARE_API_TOKEN");
    expect(readme).not.toContain("wrangler d1 create");
    expect(readme).not.toContain("wrangler r2 bucket create");
    expect(output.diffs.length).toBeGreaterThanOrEqual(8);

    const tempDir = await writeGeneratedProjectToTemp(output.files);
    try {
      const dryRun = await runWranglerDryRun(tempDir);
      expect(`${dryRun.stdout}\n${dryRun.stderr}`).toMatch(/Total Upload|dry-run|index\.js/i);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("converts vanilla-js ES module project deterministically without AI and passes Wrangler dry-run build", async () => {
    const project = await scanDirectory({
      projectId: "p4_vanilla",
      projectName: "Vanilla Edge Counter",
      dirPath: path.join(fixturesDir, "vanilla-js"),
      config: { mode: "deterministic" }
    });
    const analysis = await analyzeProject(project);
    const plan = await createMigrationPlan(project, analysis);
    const output = await executeMigrationTransformation({
      project,
      analysis,
      plan
    });

    expect(output.files.has("public/index.html")).toBe(true);
    expect(output.files.has("public/js/app.js")).toBe(true);
    expect(output.files.has("public/js/utils.js")).toBe(true);
    expect(output.transformation.aiTasksAttempted).toBe(0);

    const tempDir = await writeGeneratedProjectToTemp(output.files);
    try {
      const dryRun = await runWranglerDryRun(tempDir);
      expect(`${dryRun.stdout}\n${dryRun.stderr}`).toMatch(/Total Upload|dry-run|index\.js/i);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
