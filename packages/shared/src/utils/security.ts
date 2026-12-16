export class SecurityViolationError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SecurityViolationError";
    this.code = code;
  }
}

/**
 * Normalizes and validates a relative path inside a project or archive.
 * Rejects path traversal (..), absolute paths, drive letters, null bytes, and Windows reserved tricks.
 */
export function sanitizeRelativePath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new SecurityViolationError("INVALID_PATH", "Path must be a non-empty string");
  }
  if (rawPath.includes("\0")) {
    throw new SecurityViolationError("NULL_BYTE_PATH", "Null byte detected in file path");
  }

  // Convert backslashes to forward slashes
  const unified = rawPath.replace(/\\/g, "/").trim();

  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
    throw new SecurityViolationError(
      "ABSOLUTE_PATH_FORBIDDEN",
      `Absolute paths are not permitted: ${rawPath}`
    );
  }

  const segments = unified.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) {
    throw new SecurityViolationError("EMPTY_PATH", "Normalized path cannot be empty");
  }

  for (const seg of segments) {
    if (seg === "..") {
      throw new SecurityViolationError(
        "PATH_TRAVERSAL",
        `Path traversal segment '..' rejected in: ${rawPath}`
      );
    }
  }

  return segments.join("/");
}

/**
 * Validates ZIP entry metrics against ZIP bomb limits.
 */
export interface ZipBombLimits {
  maxFiles: number;
  maxTotalUncompressedBytes: number;
  maxSingleFileBytes?: number;
  maxCompressionRatio: number;
}

export function assertWithinZipLimits(params: {
  fileCount: number;
  totalUncompressedBytes: number;
  entryCompressedBytes: number;
  entryUncompressedBytes: number;
  limits: ZipBombLimits;
}): void {
  const {
    fileCount,
    totalUncompressedBytes,
    entryCompressedBytes,
    entryUncompressedBytes,
    limits
  } = params;

  if (fileCount > limits.maxFiles) {
    throw new SecurityViolationError(
      "ZIP_MAX_FILES_EXCEEDED",
      `Archive exceeds maximum allowed file count (${limits.maxFiles})`
    );
  }

  if (entryUncompressedBytes < 0 || totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
    throw new SecurityViolationError(
      "ZIP_MAX_SIZE_EXCEEDED",
      `Archive uncompressed payload exceeds maximum limit (${limits.maxTotalUncompressedBytes} bytes)`
    );
  }

  if (
    limits.maxSingleFileBytes &&
    entryUncompressedBytes > limits.maxSingleFileBytes
  ) {
    throw new SecurityViolationError(
      "ZIP_SINGLE_FILE_TOO_LARGE",
      `Single entry size (${entryUncompressedBytes} bytes) exceeds limit`
    );
  }

  // Check compression ratio on entries larger than 64 KB to prevent false positives on tiny text files
  if (entryUncompressedBytes > 65_536 && entryCompressedBytes > 0) {
    const ratio = entryUncompressedBytes / entryCompressedBytes;
    if (ratio > limits.maxCompressionRatio) {
      throw new SecurityViolationError(
        "ZIP_BOMB_RATIO_EXCEEDED",
        `Suspicious compression ratio (${ratio.toFixed(1)}:1) exceeds limit (${limits.maxCompressionRatio}:1)`
      );
    }
  }
}

const SECRET_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  // Private keys
  {
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]"
  },
  // OpenAI / Anthropic / Stripe / GitHub / AWS tokens
  {
    regex: /\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,})\b/g,
    replacement: "[REDACTED_API_KEY]"
  },
  {
    regex: /\b(gh[pousr]_[A-Za-z0-9]{24,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]"
  },
  {
    regex: /\b(AKIA[0-9A-Z]{16})\b/g,
    replacement: "[REDACTED_AWS_KEY]"
  },
  // Connection URLs with passwords (postgres://user:pass@host, mysql://user:pass@host, redis://:pass@host)
  {
    regex: /\b((?:postgres|postgresql|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?):\/\/[^:\s/'"]*:)(?!\[REDACTED)([^@\s'"]+)(@)/gi,
    replacement: "$1[REDACTED_PASSWORD]$3"
  },
  // Env assignments for common secret keys
  {
    regex: /^(\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_TOKEN|AUTH_TOKEN)[A-Z0-9_]*\s*=\s*)(['"]?)([^\r\n'"]{6,})\2/gm,
    replacement: "$1$2[REDACTED_SECRET]$2"
  },
  // PHP PDO and mysqli positional database password arguments
  {
    regex: /(\bnew\s+\\?PDO\s*\(\s*[^,]+,\s*[^,]+,\s*)(['"])([^'"]+)\2/gi,
    replacement: "$1$2[REDACTED_DB_PASSWORD]$2"
  },
  {
    regex: /(\b(?:new\s+\\?mysqli|mysqli_connect)\s*\(\s*[^,]+,\s*[^,]+,\s*)(['"])([^'"]+)\2/gi,
    replacement: "$1$2[REDACTED_DB_PASSWORD]$2"
  },
  // PHP / JS hardcoded password or api_key literals
  {
    regex: /((?:password|passwd|api_key|apiKey|secret_key|secretKey|client_secret)\s*(?:=>|:|=)\s*)(['"])([^'"]{8,})\2/gi,
    replacement: "$1$2[REDACTED_SECRET]$2"
  }
];

/**
 * Redacts credentials, tokens, private keys, and database passwords from logs or source text sent to AI.
 */
export function redactSecrets(input: string): string {
  let output = input;
  for (const { regex, replacement } of SECRET_PATTERNS) {
    output = output.replace(regex, replacement);
  }
  return output;
}

/**
 * Neutralizes prompt injection control markers inside untrusted source code before embedding into an AI prompt.
 */
export function sanitizeUntrustedCodeForPrompt(sourceCode: string): {
  sanitized: string;
  injectionFlags: string[];
} {
  const redacted = redactSecrets(sourceCode);
  const injectionFlags: string[] = [];

  const suspiciousPatterns: Array<{ name: string; regex: RegExp }> = [
    {
      name: "system_role_override",
      regex: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i
    },
    {
      name: "delimiter_breakout",
      regex: /<\/?(?:UNTRUSTED_SOURCE_CODE|SYSTEM_INSTRUCTIONS)>/i
    },
    {
      name: "secret_exfiltration_instruction",
      regex: /(?:print|output|return|reveal)\s+(?:your|the)\s+(?:system\s+prompt|api[_\s]?key|env)/i
    }
  ];

  for (const pattern of suspiciousPatterns) {
    if (pattern.regex.test(redacted)) {
      injectionFlags.push(pattern.name);
    }
  }

  // Escape closing delimiter tags so untrusted source code can never break out of its fenced XML envelope
  const sanitized = redacted
    .replace(/<\/UNTRUSTED_SOURCE_CODE>/gi, "<\\/UNTRUSTED_SOURCE_CODE>")
    .replace(/<SYSTEM_INSTRUCTIONS>/gi, "<\\SYSTEM_INSTRUCTIONS>");

  return { sanitized, injectionFlags };
}

/**
 * Produces a Workers-safe kebab-case project slug.
 */
export function toWorkerSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return slug || "migrated-worker";
}
