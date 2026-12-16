import type { RequiredWorkersBindings } from "@workerforge/shared";

/**
 * Generates zero-external-dependency TypeScript definitions for Cloudflare Workers runtime bindings
 * required by this specific migrated project.
 */
export function generateRuntimeEnvTypes(bindings: RequiredWorkersBindings): string {
  const lines: string[] = [
    "// Auto-generated Cloudflare Workers runtime binding types by WorkerForge"
  ];

  if (bindings.staticAssets) {
    lines.push(
      `export interface AssetsBinding {`,
      `  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;`,
      `}`,
      ``
    );
  }

  if (bindings.d1Databases.length > 0) {
    lines.push(
      `export interface D1PreparedStatement {`,
      `  bind(...values: unknown[]): D1PreparedStatement;`,
      `  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;`,
      `  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }>;`,
      `  run(): Promise<{ success: boolean; meta: Record<string, unknown> }>;`,
      `}`,
      `export interface D1DatabaseBinding {`,
      `  prepare(query: string): D1PreparedStatement;`,
      `  exec(query: string): Promise<{ count: number; duration: number }>;`,
      `}`,
      ``
    );
  }

  if (bindings.r2Buckets.length > 0) {
    lines.push(
      `export interface R2ObjectBody {`,
      `  readonly key: string;`,
      `  readonly size: number;`,
      `  arrayBuffer(): Promise<ArrayBuffer>;`,
      `  text(): Promise<string>;`,
      `}`,
      `export interface R2BucketBinding {`,
      `  get(key: string): Promise<R2ObjectBody | null>;`,
      `  put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null, options?: Record<string, unknown>): Promise<unknown>;`,
      `  delete(keys: string | string[]): Promise<void>;`,
      `}`,
      ``
    );
  }

  if (bindings.kvNamespaces.length > 0) {
    lines.push(
      `export interface KVNamespaceBinding {`,
      `  get(key: string): Promise<string | null>;`,
      `  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;`,
      `  delete(key: string): Promise<void>;`,
      `}`,
      ``
    );
  }

  if (bindings.hyperdriveConfigs.length > 0) {
    lines.push(
      `export interface HyperdriveBinding {`,
      `  readonly connectionString: string;`,
      `}`,
      ``
    );
  }

  lines.push(`export interface Env {`);
  if (bindings.staticAssets) {
    lines.push(`  ASSETS: AssetsBinding;`);
  }
  for (const d1 of bindings.d1Databases) {
    lines.push(`  ${d1.binding}: D1DatabaseBinding;`);
  }
  for (const hd of bindings.hyperdriveConfigs) {
    lines.push(`  ${hd.binding}: HyperdriveBinding;`);
  }
  for (const r2 of bindings.r2Buckets) {
    lines.push(`  ${r2.binding}: R2BucketBinding;`);
  }
  for (const kv of bindings.kvNamespaces) {
    lines.push(`  ${kv.binding}: KVNamespaceBinding;`);
  }
  for (const envKey of bindings.envVars) {
    lines.push(`  ${envKey}?: string;`);
  }
  lines.push(`}`);

  lines.push(
    ``,
    `export interface ExecutionContext {`,
    `  waitUntil(promise: Promise<unknown>): void;`,
    `  passThroughOnException(): void;`,
    `}`
  );

  return lines.join("\n") + "\n";
}
