import {
  sha256Hex,
  toWorkerSlug,
  type FileTransformationPatch
} from "@workerforge/shared";
import { createZipArchive } from "../scanner/zip-extractor.js";

export interface ExportedWorkersZip {
  fileName: string;
  zipBuffer: Buffer;
  sizeBytes: number;
  sha256: string;
  fileCount: number;
}

/**
 * Packages the generated Cloudflare Workers project into a deterministic, reproducible ZIP archive.
 */
export function exportWorkersProjectToZip(
  projectName: string,
  files: Map<string, FileTransformationPatch>
): ExportedWorkersZip {
  const entries: Record<string, string | Buffer> = {};
  for (const [relPath, patch] of files.entries()) {
    if (patch.binaryBase64) {
      entries[relPath] = Buffer.from(patch.binaryBase64, "base64");
    } else {
      entries[relPath] = patch.content;
    }
  }

  const zipBuffer = createZipArchive(entries);
  const slug = toWorkerSlug(projectName);

  return {
    fileName: `${slug}-cloudflare-worker.zip`,
    zipBuffer,
    sizeBytes: zipBuffer.byteLength,
    sha256: sha256Hex(zipBuffer),
    fileCount: files.size
  };
}
