import {
  runSandboxWranglerValidation,
  type SandboxValidationOptions
} from "@workerforge/sandbox";
import type {
  FileTransformationPatch,
  ValidationResult
} from "@workerforge/shared";
import { validatePatchSyntax } from "../transformer/index.js";

export async function validateMigratedWorkersProject(
  files: Map<string, FileTransformationPatch>,
  options: SandboxValidationOptions = {}
): Promise<ValidationResult> {
  // First verify every generated text file passes AST/JSON syntax validation
  for (const [relPath, patch] of files.entries()) {
    const syntax = validatePatchSyntax(patch);
    if (!syntax.valid) {
      return {
        valid: false,
        wranglerDryRunPassed: false,
        runtimeCheckPassed: false,
        sandboxDriver: "process",
        checks: [
          {
            name: "ast-syntax-gate",
            passed: false,
            severity: "error",
            message: `Generated file '${relPath}' failed syntax validation: ${syntax.reason}`
          }
        ],
        durationMs: 1
      };
    }
  }

  return runSandboxWranglerValidation(files, options);
}
