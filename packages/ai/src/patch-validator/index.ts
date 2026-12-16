import { analyzeJsOrTsSource } from "@workerforge/parsers";
import {
  AIStructuredPatchSchema,
  sanitizeRelativePath,
  type AIStructuredPatchOutput
} from "@workerforge/shared";

export interface PatchValidationVerdict {
  valid: boolean;
  patch?: AIStructuredPatchOutput;
  reason?: string;
}

const FORBIDDEN_MODULES = new Set([
  "child_process",
  "node:child_process",
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "net",
  "node:net",
  "tls",
  "node:tls",
  "dgram",
  "node:dgram",
  "cluster",
  "node:cluster",
  "worker_threads",
  "node:worker_threads",
  "vm",
  "node:vm"
]);

function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  // Strip optional markdown ```json ... ``` fences if returned by an LLM
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;
  return JSON.parse(candidate);
}

/**
 * Strictly validates an AI-returned patch against JSON schema, path confinement,
 * Babel TypeScript AST validity, exported handler contract, and forbidden runtime APIs.
 */
export function validateAIStructuredPatch(params: {
  rawResponseText: string;
  expectedTargetFile: string;
}): PatchValidationVerdict {
  let rawJson: unknown;
  try {
    rawJson = extractJsonObject(params.rawResponseText);
  } catch (err) {
    return {
      valid: false,
      reason: `AI response is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  const parsedSchema = AIStructuredPatchSchema.safeParse(rawJson);
  if (!parsedSchema.success) {
    return {
      valid: false,
      reason: `AI patch failed schema validation: ${parsedSchema.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`
    };
  }

  const patch = parsedSchema.data;

  // 1. Strict path confinement — AI must never write outside the exact assigned target file
  let cleanTarget: string;
  try {
    cleanTarget = sanitizeRelativePath(patch.targetFile);
  } catch (err) {
    return {
      valid: false,
      reason: `Rejected unsafe targetFile path: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  const cleanExpected = sanitizeRelativePath(params.expectedTargetFile);
  if (cleanTarget !== cleanExpected) {
    return {
      valid: false,
      reason: `AI attempted to write '${cleanTarget}' instead of assigned '${cleanExpected}'`
    };
  }

  if (!patch.transformedCode.trim()) {
    return {
      valid: false,
      reason: "AI returned empty transformedCode"
    };
  }

  // 2. AST & Runtime safety check via Babel TypeScript parser
  const astCheck = analyzeJsOrTsSource(patch.transformedCode, cleanTarget, true);
  if (!astCheck.syntaxValid) {
    return {
      valid: false,
      reason: `AI code failed Babel TypeScript AST parsing: ${astCheck.parseError}`
    };
  }

  for (const imp of astCheck.imports) {
    if (FORBIDDEN_MODULES.has(imp.source)) {
      return {
        valid: false,
        reason: `AI patch imported forbidden unsupported module '${imp.source}'`
      };
    }
  }

  for (const glob of astCheck.globalsUsed) {
    if (glob.name === "eval" || glob.name === "new Function") {
      return {
        valid: false,
        reason: `AI patch contains forbidden dynamic code execution (${glob.name})`
      };
    }
  }

  if (!astCheck.exports.includes("handle") && !astCheck.exports.includes("default")) {
    return {
      valid: false,
      reason: "AI patch must export a 'handle' route handler function (or default Worker export)"
    };
  }

  return {
    valid: true,
    patch: {
      ...patch,
      targetFile: cleanExpected
    }
  };
}
