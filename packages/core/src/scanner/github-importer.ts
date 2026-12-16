import { SecurityViolationError } from "@workerforge/shared";

export interface ParsedGithubRepo {
  owner: string;
  repo: string;
  branch?: string;
}

export function parseGithubRepoUrl(repoUrl: string, explicitBranch?: string): ParsedGithubRepo {
  let parsed: URL;
  try {
    parsed = new URL(repoUrl);
  } catch {
    throw new SecurityViolationError("INVALID_GITHUB_URL", "Malformed GitHub repository URL");
  }

  if (
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com")
  ) {
    throw new SecurityViolationError(
      "DISALLOWED_GIT_HOST",
      "Only HTTPS github.com URLs are permitted"
    );
  }

  const segments = parsed.pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length < 2) {
    throw new SecurityViolationError(
      "INVALID_GITHUB_REPO_PATH",
      "GitHub URL must include owner and repository name (https://github.com/owner/repo)"
    );
  }

  const owner = segments[0]!;
  let repo = segments[1]!;
  if (repo.endsWith(".git")) {
    repo = repo.slice(0, -4);
  }

  const safeSegmentRegex = /^[A-Za-z0-9._-]+$/;
  if (!safeSegmentRegex.test(owner) || !safeSegmentRegex.test(repo)) {
    throw new SecurityViolationError(
      "INVALID_GITHUB_IDENTIFIER",
      "Invalid characters in GitHub owner or repository name"
    );
  }

  let branch = explicitBranch?.trim() || undefined;
  if (!branch && segments[2] === "tree" && segments[3]) {
    branch = segments.slice(3).join("/");
  }

  if (branch && !/^[A-Za-z0-9._/-]{1,120}$/.test(branch)) {
    throw new SecurityViolationError("INVALID_GITHUB_BRANCH", "Invalid GitHub branch name");
  }

  return { owner, repo, branch };
}

export interface GithubDownloadOptions {
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function downloadGithubArchiveZip(
  repoUrl: string,
  branch?: string,
  options: GithubDownloadOptions = {}
): Promise<{ zipBuffer: Buffer; resolvedRepo: ParsedGithubRepo }> {
  const resolvedRepo = parseGithubRepoUrl(repoUrl, branch);
  const maxBytes = options.maxBytes ?? 52_428_800;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const candidateUrls = resolvedRepo.branch
    ? [
        `https://codeload.github.com/${resolvedRepo.owner}/${resolvedRepo.repo}/zip/refs/heads/${resolvedRepo.branch}`,
        `https://codeload.github.com/${resolvedRepo.owner}/${resolvedRepo.repo}/zip/${resolvedRepo.branch}`
      ]
    : [
        `https://github.com/${resolvedRepo.owner}/${resolvedRepo.repo}/archive/HEAD.zip`,
        `https://codeload.github.com/${resolvedRepo.owner}/${resolvedRepo.repo}/zip/refs/heads/main`,
        `https://codeload.github.com/${resolvedRepo.owner}/${resolvedRepo.repo}/zip/refs/heads/master`
      ];

  let lastStatus = 0;

  for (const archiveUrl of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(archiveUrl, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": "WorkerForge/0.2.0"
        }
      });
      lastStatus = response.status;
      if (!response.ok) {
        continue;
      }

      if (!response.body) {
        const arrayBuf = await response.arrayBuffer();
        if (arrayBuf.byteLength > maxBytes) {
          throw new SecurityViolationError(
            "GITHUB_ARCHIVE_TOO_LARGE",
            `GitHub archive exceeds maximum allowed size (${maxBytes} bytes)`
          );
        }
        return {
          zipBuffer: Buffer.from(arrayBuf),
          resolvedRepo
        };
      }

      const chunks: Buffer[] = [];
      let total = 0;
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new SecurityViolationError(
              "GITHUB_ARCHIVE_TOO_LARGE",
              `GitHub archive exceeds maximum allowed size (${maxBytes} bytes)`
            );
          }
          chunks.push(Buffer.from(value));
        }
      }

      return {
        zipBuffer: Buffer.concat(chunks),
        resolvedRepo
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(
    `Unable to download GitHub repository ${resolvedRepo.owner}/${resolvedRepo.repo}${
      resolvedRepo.branch ? ` (branch: ${resolvedRepo.branch})` : ""
    } — HTTP status ${lastStatus || "unreachable"}`
  );
}
