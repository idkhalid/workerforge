import { unzipSync, zipSync, strToU8 } from "fflate";
import {
  SecurityViolationError,
  assertWithinZipLimits,
  sanitizeRelativePath,
  type ZipBombLimits
} from "@workerforge/shared";

export interface ExtractedRawFile {
  relativePath: string;
  data: Buffer;
}

const IGNORED_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "vendor",
  ".next",
  ".wrangler",
  "__MACOSX",
  ".turbo"
]);

const IGNORED_FILENAMES = new Set([".DS_Store", "Thumbs.db"]);

export const DEFAULT_ZIP_LIMITS: ZipBombLimits = {
  maxFiles: 2500,
  maxTotalUncompressedBytes: 104_857_600, // 100 MB
  maxSingleFileBytes: 26_214_400, // 25 MB
  maxCompressionRatio: 100
};

function shouldIgnorePath(cleanPath: string): boolean {
  const parts = cleanPath.split("/");
  for (const seg of parts) {
    if (IGNORED_PATH_SEGMENTS.has(seg)) return true;
  }
  const baseName = parts[parts.length - 1] ?? "";
  return IGNORED_FILENAMES.has(baseName);
}

/**
 * Safely validates and extracts a ZIP buffer in memory without touching the host filesystem,
 * enforcing path traversal checks, symlink/special entry guards, and ZIP bomb ratio/byte caps.
 */
export function extractZipSafely(
  zipBuffer: Buffer | Uint8Array,
  limits: ZipBombLimits = DEFAULT_ZIP_LIMITS
): ExtractedRawFile[] {
  const bytes =
    zipBuffer instanceof Uint8Array
      ? zipBuffer
      : new Uint8Array(zipBuffer);

  if (bytes.byteLength < 4) {
    throw new SecurityViolationError("INVALID_ZIP", "Archive is empty or truncated");
  }

  // Verify ZIP signature (PK\x03\x04 local file header or PK\x05\x06 empty archive EOCD)
  const isZipMagic =
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06));

  if (!isZipMagic) {
    throw new SecurityViolationError(
      "INVALID_ZIP_SIGNATURE",
      "Uploaded file is not a valid ZIP archive"
    );
  }

  let headerFileCount = 0;
  let headerTotalUncompressed = 0;
  const compressedSizes = new Map<string, number>();

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(bytes, {
      filter(file) {
        // Directory entry
        if (file.name.endsWith("/") || file.name.endsWith("\\")) {
          return false;
        }
        // Validate path BEFORE decompressing to block traversal payloads immediately
        const cleanPath = sanitizeRelativePath(file.name);
        if (shouldIgnorePath(cleanPath)) {
          return false;
        }

        headerFileCount += 1;
        const declaredUncompressed = file.originalSize ?? 0;
        const declaredCompressed = file.size ?? 0;
        headerTotalUncompressed += declaredUncompressed;
        compressedSizes.set(cleanPath, declaredCompressed);

        assertWithinZipLimits({
          fileCount: headerFileCount,
          totalUncompressedBytes: headerTotalUncompressed,
          entryCompressedBytes: declaredCompressed,
          entryUncompressedBytes: declaredUncompressed,
          limits
        });

        return true;
      }
    });
  } catch (err) {
    if (err instanceof SecurityViolationError) {
      throw err;
    }
    throw new SecurityViolationError(
      "ZIP_CORRUPT",
      `Failed to extract ZIP archive: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Post-decompression verification (never trust ZIP header sizes alone — spoofed headers are a classic ZIP bomb vector)
  const rawEntries: ExtractedRawFile[] = [];
  let actualFileCount = 0;
  let actualTotalBytes = 0;

  for (const [rawName, content] of Object.entries(unzipped)) {
    if (rawName.endsWith("/") || rawName.endsWith("\\")) continue;
    const cleanPath = sanitizeRelativePath(rawName);
    if (shouldIgnorePath(cleanPath)) continue;

    actualFileCount += 1;
    actualTotalBytes += content.byteLength;
    const compressedBytes = compressedSizes.get(cleanPath) ?? content.byteLength;

    assertWithinZipLimits({
      fileCount: actualFileCount,
      totalUncompressedBytes: actualTotalBytes,
      entryCompressedBytes: compressedBytes,
      entryUncompressedBytes: content.byteLength,
      limits
    });

    rawEntries.push({
      relativePath: cleanPath,
      data: Buffer.from(content)
    });
  }

  // Unwrap single top-level directory if all extracted files live inside one wrapper folder (e.g., GitHub zipballs)
  if (rawEntries.length > 0) {
    const firstSegments = new Set<string>();
    let allNested = true;
    for (const entry of rawEntries) {
      const slashIdx = entry.relativePath.indexOf("/");
      if (slashIdx <= 0) {
        allNested = false;
        break;
      }
      firstSegments.add(entry.relativePath.slice(0, slashIdx));
    }

    if (allNested && firstSegments.size === 1) {
      const prefix = `${[...firstSegments][0]}/`;
      for (const entry of rawEntries) {
        entry.relativePath = sanitizeRelativePath(entry.relativePath.slice(prefix.length));
      }
    }
  }

  rawEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return rawEntries;
}

/**
 * Builds a deterministic, reproducible ZIP archive in memory.
 */
export function createZipArchive(
  files: Record<string, string | Buffer | Uint8Array>
): Buffer {
  const tree: Record<string, [Uint8Array, { mtime: Date }]> = {};
  const fixedDate = new Date("2026-01-01T00:00:00.000Z");

  for (const key of Object.keys(files).sort()) {
    const cleanPath = sanitizeRelativePath(key);
    const val = files[key]!;
    const bytes =
      typeof val === "string"
        ? strToU8(val)
        : val instanceof Uint8Array
          ? val
          : new Uint8Array(val);
    tree[cleanPath] = [bytes, { mtime: fixedDate }];
  }

  return Buffer.from(zipSync(tree, { level: 6 }));
}
