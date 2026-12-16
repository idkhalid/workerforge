import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type { AppConfig } from "@workerforge/config";
import {
  GithubImportSchema,
  SecurityViolationError,
  generateId,
  sha256Hex
} from "@workerforge/shared";
import {
  downloadGithubArchiveZip,
  extractZipSafely,
  scanExtractedFiles,
  type ExtractedRawFile
} from "@workerforge/core";
import {
  artifacts,
  asc,
  eq,
  projectFiles,
  projects,
  type WorkerForgeDb
} from "@workerforge/database";
import type { ObjectStorage } from "@workerforge/storage";
import { getOwnedProject } from "./auth.js";

export interface ImportRoutesDeps {
  db: WorkerForgeDb;
  storage: ObjectStorage;
  config: AppConfig;
  requireAuth: preHandlerHookHandler;
  githubFetchImpl?: typeof fetch;
}

async function persistImportedArchive(params: {
  db: WorkerForgeDb;
  storage: ObjectStorage;
  config: AppConfig;
  projectId: string;
  projectName: string;
  sourceType: "zip" | "github";
  zipBuffer: Buffer;
  archiveFileName: string;
  sourceRepoUrl?: string;
  sourceBranch?: string;
}) {
  const {
    db,
    storage,
    config,
    projectId,
    projectName,
    sourceType,
    zipBuffer,
    archiveFileName,
    sourceRepoUrl,
    sourceBranch
  } = params;

  const rawFiles: ExtractedRawFile[] = extractZipSafely(zipBuffer, {
    maxFiles: config.MAX_EXTRACTED_FILES,
    maxTotalUncompressedBytes: config.MAX_EXTRACTED_BYTES,
    maxCompressionRatio: config.MAX_COMPRESSION_RATIO
  });

  if (rawFiles.length === 0) {
    throw new SecurityViolationError(
      "EMPTY_PROJECT_ARCHIVE",
      "The imported archive contains no valid source files"
    );
  }

  // Clean up any previously imported files for this project before re-importing
  const oldFiles = await db
    .select({ storageKey: projectFiles.storageKey })
    .from(projectFiles)
    .where(eq(projectFiles.projectId, projectId));
  for (const old of oldFiles) {
    await storage.deleteObject(old.storageKey).catch(() => undefined);
  }
  await db.delete(projectFiles).where(eq(projectFiles.projectId, projectId));

  // Store source ZIP artifact in Object Storage (never in PostgreSQL)
  const artifactId = generateId("art");
  const zipStorageKey = `projects/${projectId}/artifacts/${artifactId}.zip`;
  await storage.putObject(zipStorageKey, zipBuffer, "application/zip");

  const expiresAt = new Date(
    Date.now() + config.ARTIFACT_TTL_HOURS * 3600 * 1000
  );

  await db.insert(artifacts).values({
    id: artifactId,
    projectId,
    kind: "source_zip",
    fileName: archiveFileName,
    mimeType: "application/zip",
    sizeBytes: zipBuffer.byteLength,
    sha256: sha256Hex(zipBuffer),
    storageKey: zipStorageKey,
    expiresAt
  });

  const scannedContext = scanExtractedFiles({
    projectId,
    projectName,
    rawFiles
  });

  const rawByPath = new Map(rawFiles.map((r) => [r.relativePath, r.data]));
  let totalSizeBytes = 0;

  for (const scanned of scannedContext.files) {
    const fileId = generateId("file");
    const fileStorageKey = `projects/${projectId}/source/${scanned.relativePath}`;
    const rawBuf = rawByPath.get(scanned.relativePath)!;
    totalSizeBytes += scanned.sizeBytes;

    await storage.putObject(
      fileStorageKey,
      rawBuf,
      scanned.isBinary ? "application/octet-stream" : "text/plain; charset=utf-8"
    );

    await db.insert(projectFiles).values({
      id: fileId,
      projectId,
      relativePath: scanned.relativePath,
      language: scanned.language,
      sizeBytes: scanned.sizeBytes,
      sha256: scanned.sha256,
      isBinary: scanned.isBinary,
      storageKey: fileStorageKey
    });
  }

  const now = new Date();
  await db
    .update(projects)
    .set({
      sourceType,
      sourceRepoUrl: sourceRepoUrl ?? null,
      sourceBranch: sourceBranch ?? null,
      sourceArtifactId: artifactId,
      primaryFramework: scannedContext.primaryFramework,
      status: "imported",
      fileCount: scannedContext.files.length,
      totalSizeBytes,
      updatedAt: now
    })
    .where(eq(projects.id, projectId));

  const [updatedProject] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  return {
    project: updatedProject!,
    scanSummary: {
      fileCount: scannedContext.files.length,
      totalSizeBytes,
      languages: scannedContext.languages,
      primaryFramework: scannedContext.primaryFramework,
      detectedFrameworks: scannedContext.detectedFrameworks,
      dependencies: scannedContext.dependencies,
      entrypoints: scannedContext.entrypoints
    }
  };
}

export function registerImportRoutes(
  app: FastifyInstance,
  deps: ImportRoutesDeps
): void {
  const { db, storage, config, requireAuth, githubFetchImpl } = deps;

  app.post(
    "/api/projects/:id/upload",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = await getOwnedProject(db, id, request.authUser!.id);
      if (!project) {
        return reply.code(404).send({
          error: "PROJECT_NOT_FOUND",
          message: "Project not found"
        });
      }

      const filePart = await request.file();
      if (!filePart) {
        return reply.code(400).send({
          error: "MISSING_ZIP_FILE",
          message: "Multipart 'file' field with a ZIP archive is required"
        });
      }

      const zipBuffer = await filePart.toBuffer();
      if (filePart.file.truncated || zipBuffer.byteLength > config.MAX_UPLOAD_BYTES) {
        return reply.code(413).send({
          error: "PAYLOAD_TOO_LARGE",
          message: `ZIP archive exceeds maximum size (${config.MAX_UPLOAD_BYTES} bytes)`
        });
      }

      try {
        const result = await persistImportedArchive({
          db,
          storage,
          config,
          projectId: project.id,
          projectName: project.name,
          sourceType: "zip",
          zipBuffer,
          archiveFileName: filePart.filename || `${project.id}.zip`
        });
        return reply.code(200).send(result);
      } catch (err) {
        if (err instanceof SecurityViolationError) {
          return reply.code(422).send({
            error: err.code,
            message: err.message
          });
        }
        throw err;
      }
    }
  );

  app.post(
    "/api/projects/:id/github",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = await getOwnedProject(db, id, request.authUser!.id);
      if (!project) {
        return reply.code(404).send({
          error: "PROJECT_NOT_FOUND",
          message: "Project not found"
        });
      }

      const body = GithubImportSchema.parse(request.body);

      try {
        const { zipBuffer, resolvedRepo } = await downloadGithubArchiveZip(
          body.repoUrl,
          body.branch,
          {
            maxBytes: config.MAX_UPLOAD_BYTES,
            fetchImpl: githubFetchImpl
          }
        );

        const result = await persistImportedArchive({
          db,
          storage,
          config,
          projectId: project.id,
          projectName: project.name,
          sourceType: "github",
          zipBuffer,
          archiveFileName: `${resolvedRepo.owner}-${resolvedRepo.repo}.zip`,
          sourceRepoUrl: body.repoUrl,
          sourceBranch: resolvedRepo.branch ?? "HEAD"
        });
        return reply.code(200).send(result);
      } catch (err) {
        if (err instanceof SecurityViolationError) {
          return reply.code(422).send({
            error: err.code,
            message: err.message
          });
        }
        return reply.code(502).send({
          error: "GITHUB_IMPORT_FAILED",
          message: err instanceof Error ? err.message : "GitHub import failed"
        });
      }
    }
  );

  app.get(
    "/api/projects/:id/files",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = await getOwnedProject(db, id, request.authUser!.id);
      if (!project) {
        return reply.code(404).send({
          error: "PROJECT_NOT_FOUND",
          message: "Project not found"
        });
      }

      const files = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.projectId, project.id))
        .orderBy(asc(projectFiles.relativePath));

      return { files };
    }
  );
}
