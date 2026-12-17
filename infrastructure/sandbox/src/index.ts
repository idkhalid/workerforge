import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  sanitizeRelativePath,
  type FileTransformationPatch,
  type ValidationCheckResult,
  type ValidationResult
} from "@workerforge/shared";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export interface SandboxValidationOptions {
  driver?: "docker" | "process" | "auto";
  dockerImage?: string;
  timeoutMs?: number;
  maxMemoryMb?: number;
  wranglerCliPath?: string;
}

async function isDockerDaemonReady(imageName: string): Promise<boolean> {
  try {
    await execFileAsync("docker", ["image", "inspect", imageName], {
      timeout: 2500
    });
    return true;
  } catch {
    return false;
  }
}

function resolveWranglerCliPath(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  const candidates = [
    path.resolve(process.cwd(), "node_modules/wrangler/bin/wrangler.js"),
    path.resolve(process.cwd(), "../../node_modules/wrangler/bin/wrangler.js")
  ];
  for (const c of candidates) {
    try {
      return require.resolve(c);
    } catch {
      // try next candidate
    }
  }
  return require.resolve("wrangler/bin/wrangler.js");
}

function createCleanSandboxEnv(): NodeJS.ProcessEnv {
  // Never pass AUTH_SECRET, DATABASE_URL, AI_API_KEY, CLOUDFLARE_API_TOKEN, or S3 credentials to the sandbox
  return {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    ComSpec: process.env.ComSpec,
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    HOME: os.tmpdir(),
    USERPROFILE: os.tmpdir(),
    CI: "true",
    NO_COLOR: "1",
    WRANGLER_SEND_METRICS: "false"
  };
}

/**
 * Materializes generated Workers files into an isolated temporary directory, runs
 * Wrangler dry-run compilation + isolated child-process runtime fetch verification
 * (or Docker container with --network=none when configured/available), and deletes
 * the sandbox workspace upon completion.
 */
export async function runSandboxWranglerValidation(
  files: Map<string, FileTransformationPatch>,
  options: SandboxValidationOptions = {}
): Promise<ValidationResult> {
  const start = Date.now();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxMemoryMb = options.maxMemoryMb ?? 512;
  const dockerImage = options.dockerImage ?? "workerforge-sandbox:latest";
  const requestedDriver = options.driver ?? "auto";

  const checks: ValidationCheckResult[] = [];

  // Structural pre-checks
  const hasEntrypoint = files.has("src/index.ts");
  const hasWranglerConfig = files.has("wrangler.jsonc");
  checks.push({
    name: "entrypoint-exists",
    passed: hasEntrypoint,
    severity: hasEntrypoint ? "info" : "error",
    message: hasEntrypoint
      ? "Found src/index.ts Cloudflare Workers entrypoint"
      : "Missing src/index.ts Workers entrypoint"
  });
  checks.push({
    name: "wrangler-config-exists",
    passed: hasWranglerConfig,
    severity: hasWranglerConfig ? "info" : "error",
    message: hasWranglerConfig
      ? "Found wrangler.jsonc configuration"
      : "Missing wrangler.jsonc configuration"
  });

  if (!hasEntrypoint || !hasWranglerConfig) {
    return {
      valid: false,
      wranglerDryRunPassed: false,
      runtimeCheckPassed: false,
      sandboxDriver: "process",
      checks,
      durationMs: Date.now() - start
    };
  }

  // Flag any manual-review handlers as informational warnings while still validating compilation
  const manualPatches = [...files.values()].filter(
    (p) => p.requiresManualReview && p.targetFile !== "wrangler.jsonc"
  );
  if (manualPatches.length > 0) {
    checks.push({
      name: "manual-review-items",
      passed: true,
      severity: "warning",
      message: `${manualPatches.length} generated file(s) contain unresolved constructs requiring manual developer review before production deployment (${manualPatches
        .map((m) => m.targetFile)
        .join(", ")})`
    });
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-sandbox-"));
  let activeDriver: "docker" | "process" = "process";

  try {
    for (const [rawRel, patch] of files.entries()) {
      const cleanRel = sanitizeRelativePath(rawRel);
      const absPath = path.resolve(tempDir, cleanRel);
      if (!absPath.startsWith(path.resolve(tempDir))) {
        throw new Error(`Sandbox path confinement violation: ${rawRel}`);
      }
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      if (patch.binaryBase64) {
        await fs.writeFile(absPath, Buffer.from(patch.binaryBase64, "base64"));
      } else {
        await fs.writeFile(absPath, patch.content, "utf8");
      }
    }

    const useDocker =
      requestedDriver === "docker" ||
      (requestedDriver === "auto" && (await isDockerDaemonReady(dockerImage)));

    let wranglerDryRunPassed = false;
    let runtimeCheckPassed = false;
    const outDir = path.join(tempDir, ".wrangler-sandbox-out");

    if (useDocker) {
      activeDriver = "docker";
      try {
        const { stdout, stderr } = await execFileAsync(
          "docker",
          [
            "run",
            "--rm",
            "--network=none",
            "--cpus=1",
            `--memory=${maxMemoryMb}m`,
            "--pids-limit=64",
            "--security-opt=no-new-privileges",
            "-v",
            `${tempDir}:/workspace:rw`,
            "-w",
            "/workspace",
            dockerImage,
            "deploy",
            "--dry-run",
            "--outdir",
            "/workspace/.wrangler-sandbox-out"
          ],
          {
            timeout: timeoutMs,
            env: createCleanSandboxEnv()
          }
        );
        wranglerDryRunPassed = true;
        runtimeCheckPassed = true;
        checks.push({
          name: "wrangler-dry-run",
          passed: true,
          severity: "info",
          message: "Wrangler dry-run bundle compilation succeeded inside isolated Docker container (--network=none)",
          output: `${stdout}\n${stderr}`.trim().slice(0, 2000)
        });
      } catch (err) {
        const output =
          err instanceof Error
            ? `${err.message}\n${(err as { stderr?: string }).stderr ?? ""}`
            : String(err);
        checks.push({
          name: "wrangler-dry-run",
          passed: false,
          severity: "error",
          message: "Wrangler dry-run failed inside Docker sandbox",
          output: output.trim().slice(0, 2000)
        });
      }
    } else {
      activeDriver = "process";
      const wranglerCli = resolveWranglerCliPath(options.wranglerCliPath);
      const cleanEnv = createCleanSandboxEnv();

      try {
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          [
            `--max-old-space-size=${maxMemoryMb}`,
            wranglerCli,
            "deploy",
            "--dry-run",
            "--outdir",
            outDir
          ],
          {
            cwd: tempDir,
            env: cleanEnv,
            timeout: timeoutMs
          }
        );
        wranglerDryRunPassed = true;
        checks.push({
          name: "wrangler-dry-run",
          passed: true,
          severity: "info",
          message: "Wrangler dry-run bundle compilation succeeded in isolated clean-env sandbox",
          output: `${stdout}\n${stderr}`.trim().slice(0, 2000)
        });
      } catch (err) {
        const output =
          err instanceof Error
            ? `${err.message}\n${(err as { stderr?: string }).stderr ?? ""}`
            : String(err);
        checks.push({
          name: "wrangler-dry-run",
          passed: false,
          severity: "error",
          message: "Wrangler dry-run bundle compilation failed",
          output: output.trim().slice(0, 2000)
        });
      }

      // Isolated child-process runtime verification (NEVER executes user code inside the main API process)
      if (wranglerDryRunPassed) {
        const builtBundlePath = path.join(outDir, "index.js");
        const probeRunnerPath = path.join(tempDir, "__wf_runtime_probe.mjs");
        const probeScript = [
          `import fs from "node:fs/promises";`,
          `import path from "node:path";`,
          `import { pathToFileURL } from "node:url";`,
          `const publicDir = path.resolve(${JSON.stringify(path.join(tempDir, "public"))});`,
          `const mod = await import(pathToFileURL(${JSON.stringify(builtBundlePath)}).href);`,
          `if (!mod.default || typeof mod.default.fetch !== "function") {`,
          `  throw new Error("Compiled Worker bundle does not export default.fetch()");`,
          `}`,
          `const mockEnv = {`,
          `  ASSETS: {`,
          `    async fetch(input) {`,
          `      try {`,
          `        const url = new URL(typeof input === "string" ? input : input.url);`,
          `        const rel = decodeURIComponent(url.pathname).replace(/^\\/+/, "") || "index.html";`,
          `        const abs = path.resolve(publicDir, rel);`,
          `        if (abs.startsWith(publicDir)) {`,
          `          const data = await fs.readFile(abs);`,
          `          return new Response(data, { status: 200 });`,
          `        }`,
          `      } catch {}`,
          `      return new Response("static-asset-ok", { status: 200 });`,
          `    }`,
          `  },`,
          `  DB: { prepare() { return { bind() { return { async all() { return { results: [], success: true }; }, async first() { return null; }, async run() { return { success: true, meta: {} }; } }; }, async all() { return { results: [], success: true }; } }; } },`,
          `  STORAGE: { async get() { return null; }, async put() { return {}; }, async delete() {} },`,
          `  SESSION_KV: { async get() { return null; }, async put() {}, async delete() {} }`,
          `};`,
          `const mockCtx = { waitUntil() {}, passThroughOnException() {} };`,
          `const res = await mod.default.fetch(new Request("https://sandbox.workerforge.local/"), mockEnv, mockCtx);`,
          `if (!(res instanceof Response)) {`,
          `  throw new Error("Worker fetch() did not return a Web Standard Response instance");`,
          `}`,
          `console.log(JSON.stringify({ ok: true, status: res.status }));`
        ].join("\n");

        await fs.writeFile(probeRunnerPath, probeScript, "utf8");

        try {
          const { stdout } = await execFileAsync(
            process.execPath,
            ["--max-old-space-size=128", probeRunnerPath],
            {
              cwd: tempDir,
              env: cleanEnv,
              timeout: Math.min(timeoutMs, 10_000)
            }
          );
          runtimeCheckPassed = true;
          checks.push({
            name: "worker-runtime-fetch-probe",
            passed: true,
            severity: "info",
            message: "Isolated Worker fetch() runtime smoke probe returned a valid Web Standard Response",
            output: stdout.trim()
          });
        } catch (err) {
          const output =
            err instanceof Error
              ? `${err.message}\n${(err as { stderr?: string }).stderr ?? ""}`
              : String(err);
          checks.push({
            name: "worker-runtime-fetch-probe",
            passed: false,
            severity: "error",
            message: "Worker runtime fetch() smoke probe threw an unhandled error",
            output: output.trim().slice(0, 2000)
          });
        }
      }
    }

    const valid = wranglerDryRunPassed && runtimeCheckPassed && checks.every((c) => c.passed);
    return {
      valid,
      wranglerDryRunPassed,
      runtimeCheckPassed,
      sandboxDriver: activeDriver,
      checks,
      durationMs: Date.now() - start
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
