import {
  scanExtractedFiles,
  type ExtractedRawFile
} from "@workerforge/core";
import {
  asc,
  eq,
  projectFiles,
  projects,
  type WorkerForgeDb
} from "@workerforge/database";
import type { MigrationConfig, ProjectContext } from "@workerforge/shared";
import type { ObjectStorage } from "@workerforge/storage";

export async function loadProjectContextFromStorage(params: {
  db: WorkerForgeDb;
  storage: ObjectStorage;
  projectId: string;
  config?: MigrationConfig;
}): Promise<ProjectContext> {
  const { db, storage, projectId, config } = params;

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) {
    throw new Error(`Project ${projectId} does not exist`);
  }

  const storedFiles = await db
    .select()
    .from(projectFiles)
    .where(eq(projectFiles.projectId, projectId))
    .orderBy(asc(projectFiles.relativePath));

  if (storedFiles.length === 0) {
    throw new Error(
      `Project ${projectId} has no imported source files. Upload a ZIP or import a GitHub repository first.`
    );
  }

  const rawFiles: ExtractedRawFile[] = [];
  for (const row of storedFiles) {
    const data = await storage.getObject(row.storageKey);
    rawFiles.push({
      relativePath: row.relativePath,
      data
    });
  }

  return scanExtractedFiles({
    projectId: project.id,
    projectName: project.name,
    rawFiles,
    config
  });
}
