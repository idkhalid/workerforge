import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { analyzeProject, createMigrationPlan } from "@workerforge/core";
import { generateId } from "@workerforge/shared";
import {
  analyses,
  desc,
  eq,
  projects,
  type WorkerForgeDb
} from "@workerforge/database";
import type { ObjectStorage } from "@workerforge/storage";
import type { JobQueueService } from "@workerforge/worker";
import { getOwnedProject } from "./auth.js";
import { loadProjectContextFromStorage } from "./project-loader.js";

export async function executeAnalyzeProjectJob(params: {
  db: WorkerForgeDb;
  storage: ObjectStorage;
  projectId: string;
  analysisId: string;
}): Promise<void> {
  const { db, storage, projectId, analysisId } = params;

  await db
    .update(analyses)
    .set({ status: "running" })
    .where(eq(analyses.id, analysisId));

  try {
    const projectCtx = await loadProjectContextFromStorage({
      db,
      storage,
      projectId,
      config: { mode: "deterministic" }
    });

    const result = await analyzeProject(projectCtx);

    await db
      .update(analyses)
      .set({
        status: "completed",
        primaryFramework: result.primaryFramework,
        detectedLanguages: result.detectedLanguages,
        frameworks: result.frameworks,
        dependencies: result.dependencies,
        entrypoints: result.entrypoints,
        routes: result.routes,
        issues: result.issues,
        issueCounts: result.issueCounts,
        databaseMappings: result.databaseMappings,
        storageMappings: result.storageMappings,
        summary: result.summary,
        completedAt: new Date()
      })
      .where(eq(analyses.id, analysisId));

    await db
      .update(projects)
      .set({
        primaryFramework: result.primaryFramework,
        status: "analyzed",
        updatedAt: new Date()
      })
      .where(eq(projects.id, projectId));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db
      .update(analyses)
      .set({
        status: "failed",
        errorMessage: msg,
        completedAt: new Date()
      })
      .where(eq(analyses.id, analysisId));

    await db
      .update(projects)
      .set({
        status: "failed",
        updatedAt: new Date()
      })
      .where(eq(projects.id, projectId));
  }
}

export function registerAnalysisRoutes(
  app: FastifyInstance,
  deps: {
    db: WorkerForgeDb;
    storage: ObjectStorage;
    queue: JobQueueService;
    requireAuth: preHandlerHookHandler;
  }
): void {
  const { db, storage, queue, requireAuth } = deps;

  app.post(
    "/api/projects/:id/analyze",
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

      if (project.fileCount <= 0) {
        return reply.code(400).send({
          error: "PROJECT_NOT_IMPORTED",
          message: "Import a ZIP archive or GitHub repository before running analysis"
        });
      }

      const analysisId = generateId("anl");
      await db.insert(analyses).values({
        id: analysisId,
        projectId: project.id,
        status: "queued"
      });

      await db
        .update(projects)
        .set({
          status: "analyzing",
          updatedAt: new Date()
        })
        .where(eq(projects.id, project.id));

      await queue.enqueue({
        type: "analyze_project",
        projectId: project.id,
        analysisId,
        userId: request.authUser!.id
      });

      return reply.code(202).send({
        analysisId,
        projectId: project.id,
        status: "queued"
      });
    }
  );

  app.get(
    "/api/projects/:id/analysis",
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

      const [latestAnalysis] = await db
        .select()
        .from(analyses)
        .where(eq(analyses.projectId, project.id))
        .orderBy(desc(analyses.createdAt))
        .limit(1);

      if (!latestAnalysis) {
        return reply.code(404).send({
          error: "ANALYSIS_NOT_FOUND",
          message: "No compatibility analysis has been run for this project yet"
        });
      }

      let previewPlan = null;
      if (latestAnalysis.status === "completed") {
        try {
          const projectCtx = await loadProjectContextFromStorage({
            db,
            storage,
            projectId: project.id,
            config: { mode: "deterministic" }
          });
          previewPlan = await createMigrationPlan(projectCtx, {
            projectId: project.id,
            detectedLanguages: latestAnalysis.detectedLanguages,
            primaryFramework: latestAnalysis.primaryFramework,
            frameworks: latestAnalysis.frameworks,
            dependencies: latestAnalysis.dependencies,
            entrypoints: latestAnalysis.entrypoints,
            routes: latestAnalysis.routes,
            issues: latestAnalysis.issues,
            issueCounts: latestAnalysis.issueCounts,
            databaseMappings: latestAnalysis.databaseMappings,
            storageMappings: latestAnalysis.storageMappings,
            summary: latestAnalysis.summary
          });
        } catch {
          previewPlan = null;
        }
      }

      return {
        analysis: latestAnalysis,
        previewPlan
      };
    }
  );
}
