import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { loadConfig, type AppConfig } from "@workerforge/config";
import {
  CreateProjectSchema,
  LoginUserSchema,
  RegisterUserSchema,
  UpdateAISettingsSchema,
  encryptSecret,
  generateId,
  hashPassword,
  signAuthToken,
  verifyPassword,
  type OptionalAIService
} from "@workerforge/shared";
import {
  aiProviderConfigs,
  aiUsageLogs,
  artifacts,
  createDatabaseConnection,
  desc,
  eq,
  projectFiles,
  projects,
  users,
  type DatabaseConnection
} from "@workerforge/database";
import { createObjectStorage, type ObjectStorage } from "@workerforge/storage";
import { createJobQueueService, type JobQueueService } from "@workerforge/worker";
import { getOwnedProject, makeRequireAuth } from "./auth.js";
import { registerImportRoutes } from "./import-routes.js";
import {
  executeAnalyzeProjectJob,
  registerAnalysisRoutes
} from "./analysis-routes.js";
import {
  executeRunMigrationJob,
  executeValidateMigrationJob,
  registerMigrationRoutes
} from "./migration-routes.js";

export interface BuildServerOptions {
  config?: AppConfig;
  dbConnection?: DatabaseConnection;
  storage?: ObjectStorage;
  queue?: JobQueueService;
  githubFetchImpl?: typeof fetch;
  aiServiceOverride?: OptionalAIService;
  logger?: boolean;
}

export interface ApiServerContext {
  app: FastifyInstance;
  config: AppConfig;
  dbConnection: DatabaseConnection;
  storage: ObjectStorage;
  queue: JobQueueService;
  close: () => Promise<void>;
}

export async function buildApiServer(
  options: BuildServerOptions = {}
): Promise<ApiServerContext> {
  const config = options.config ?? loadConfig();
  const dbConnection =
    options.dbConnection ?? (await createDatabaseConnection(config.DATABASE_URL));
  const storage = options.storage ?? createObjectStorage(config);
  const queue = options.queue ?? (await createJobQueueService(config));
  const { db } = dbConnection;

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: config.MAX_UPLOAD_BYTES
  });

  // Register background worker dispatcher for queued jobs
  queue.registerHandler(async (payload) => {
    if (payload.type === "analyze_project") {
      await executeAnalyzeProjectJob({
        db,
        storage,
        projectId: payload.projectId,
        analysisId: payload.analysisId
      });
    } else if (payload.type === "run_migration") {
      await executeRunMigrationJob({
        db,
        storage,
        config,
        projectId: payload.projectId,
        migrationId: payload.migrationId,
        userId: payload.userId,
        aiServiceOverride: options.aiServiceOverride
      });
    } else if (payload.type === "validate_migration") {
      await executeValidateMigrationJob({
        db,
        storage,
        config,
        migrationId: payload.migrationId
      });
    }
  });

  await app.register(cors, {
    origin: true,
    credentials: true
  });

  await app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute"
  });

  await app.register(multipart, {
    limits: {
      fileSize: config.MAX_UPLOAD_BYTES,
      files: 1
    }
  });

  app.setErrorHandler(async (error, _request, reply) => {
    if (error instanceof ZodError) {
      await reply.code(400).send({
        error: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: error.flatten()
      });
      return;
    }

    const statusCode =
      typeof (error as { statusCode?: number }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 500;

    await reply.code(statusCode).send({
      error: (error as { code?: string }).code ?? "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : "Unexpected server error"
    });
  });

  const requireAuth = makeRequireAuth(db, config.AUTH_SECRET);

  // Health Check
  app.get("/api/health", async () => {
    return {
      status: "ok",
      version: "0.2.0",
      drivers: {
        database: dbConnection.driver,
        storage: storage.driver,
        queue: queue.driver
      },
      ai: {
        envEnabled: config.AI_ENABLED,
        optional: true
      }
    };
  });

  // Authentication Routes
  app.post("/api/auth/register", async (request, reply) => {
    const body = RegisterUserSchema.parse(request.body);
    const normalizedEmail = body.email.toLowerCase();

    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    if (existing) {
      return reply.code(409).send({
        error: "EMAIL_ALREADY_REGISTERED",
        message: "An account with this email already exists"
      });
    }

    const userId = generateId("usr");
    const passwordHash = await hashPassword(body.password);

    await db.insert(users).values({
      id: userId,
      email: normalizedEmail,
      name: body.name,
      passwordHash
    });

    const token = signAuthToken(
      { sub: userId, email: normalizedEmail },
      config.AUTH_SECRET
    );

    return reply.code(201).send({
      user: {
        id: userId,
        email: normalizedEmail,
        name: body.name
      },
      token
    });
  });

  app.post("/api/auth/login", async (request, reply) => {
    const body = LoginUserSchema.parse(request.body);
    const normalizedEmail = body.email.toLowerCase();

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    if (!user) {
      return reply.code(401).send({
        error: "INVALID_CREDENTIALS",
        message: "Invalid email or password"
      });
    }

    const valid = await verifyPassword(body.password, user.passwordHash);
    if (!valid) {
      return reply.code(401).send({
        error: "INVALID_CREDENTIALS",
        message: "Invalid email or password"
      });
    }

    const token = signAuthToken(
      { sub: user.id, email: user.email },
      config.AUTH_SECRET
    );

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name
      },
      token
    };
  });

  if (config.NODE_ENV !== "production") {
    app.post("/api/auth/dev-session", async () => {
      const devEmail = "developer@workerforge.local";
      let [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, devEmail))
        .limit(1);

      if (!user) {
        const userId = generateId("usr");
        const passwordHash = await hashPassword("workerforge-local-dev");
        await db.insert(users).values({
          id: userId,
          email: devEmail,
          name: "Local Developer",
          passwordHash
        });
        [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      }

      const token = signAuthToken(
        { sub: user!.id, email: user!.email },
        config.AUTH_SECRET
      );

      return {
        user: {
          id: user!.id,
          email: user!.email,
          name: user!.name
        },
        token
      };
    });
  }

  app.get("/api/auth/me", { preHandler: requireAuth }, async (request) => {
    return { user: request.authUser! };
  });

  // Project Management Routes
  app.post("/api/projects", { preHandler: requireAuth }, async (request, reply) => {
    const body = CreateProjectSchema.parse(request.body);
    const projectId = generateId("prj");
    const now = new Date();

    await db.insert(projects).values({
      id: projectId,
      userId: request.authUser!.id,
      name: body.name,
      description: body.description ?? "",
      status: "created",
      primaryFramework: "unknown",
      createdAt: now,
      updatedAt: now
    });

    const [created] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);

    return reply.code(201).send({ project: created });
  });

  app.get("/api/projects", { preHandler: requireAuth }, async (request) => {
    const list = await db
      .select()
      .from(projects)
      .where(eq(projects.userId, request.authUser!.id))
      .orderBy(desc(projects.createdAt));

    return { projects: list };
  });

  app.get("/api/projects/:id", { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = await getOwnedProject(db, id, request.authUser!.id);
    if (!project) {
      return reply.code(404).send({
        error: "PROJECT_NOT_FOUND",
        message: "Project not found"
      });
    }
    return { project };
  });

  app.delete("/api/projects/:id", { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = await getOwnedProject(db, id, request.authUser!.id);
    if (!project) {
      return reply.code(404).send({
        error: "PROJECT_NOT_FOUND",
        message: "Project not found"
      });
    }

    const files = await db
      .select({ storageKey: projectFiles.storageKey })
      .from(projectFiles)
      .where(eq(projectFiles.projectId, id));
    const projectArtifacts = await db
      .select({ storageKey: artifacts.storageKey })
      .from(artifacts)
      .where(eq(artifacts.projectId, id));

    for (const item of [...files, ...projectArtifacts]) {
      await storage.deleteObject(item.storageKey).catch(() => undefined);
    }

    await db.delete(projects).where(eq(projects.id, id));
    return { deleted: true, projectId: id };
  });

  // Project Import & Scanner Routes (Phase 2)
  registerImportRoutes(app, {
    db,
    storage,
    config,
    requireAuth,
    githubFetchImpl: options.githubFetchImpl
  });

  // Compatibility Analyzer & Planner Routes (Phase 3)
  registerAnalysisRoutes(app, {
    db,
    storage,
    queue,
    requireAuth
  });

  // Migration Execution, Logs, Unified Diff, Validation & ZIP Export Routes (Phase 7)
  registerMigrationRoutes(app, {
    db,
    storage,
    queue,
    requireAuth
  });

  // Optional AI Settings Routes (Credentials encrypted at rest, never returned raw)
  app.get("/api/settings/ai/providers", { preHandler: requireAuth }, async () => {
    return {
      providers: [
        {
          id: "openai-compatible",
          name: "OpenAI-Compatible API (OpenAI, OpenRouter, Gemini OpenAI, Ollama)",
          defaultBaseUrl: "https://api.openai.com/v1",
          requiresApiKey: true
        },
        {
          id: "ollama-local",
          name: "Local Ollama (OpenAI-Compatible Endpoint)",
          defaultBaseUrl: "http://127.0.0.1:11434/v1",
          requiresApiKey: false
        }
      ]
    };
  });

  app.get("/api/settings/ai", { preHandler: requireAuth }, async (request) => {
    const [record] = await db
      .select()
      .from(aiProviderConfigs)
      .where(eq(aiProviderConfigs.userId, request.authUser!.id))
      .limit(1);

    if (!record) {
      return {
        settings: {
          enabled: config.AI_ENABLED,
          provider: config.AI_PROVIDER || "openai-compatible",
          model: config.AI_MODEL || "",
          baseUrl: config.AI_BASE_URL || "",
          hasApiKey: Boolean(config.AI_API_KEY),
          configured: Boolean(config.AI_ENABLED && (config.AI_API_KEY || config.AI_BASE_URL))
        }
      };
    }

    return {
      settings: {
        enabled: record.enabled,
        provider: record.provider,
        model: record.model,
        baseUrl: record.baseUrl,
        hasApiKey: record.hasApiKey,
        configured: Boolean(
          record.enabled && record.model && (record.hasApiKey || record.provider === "ollama-local")
        )
      }
    };
  });

  app.put("/api/settings/ai", { preHandler: requireAuth }, async (request) => {
    const body = UpdateAISettingsSchema.parse(request.body);
    const userId = request.authUser!.id;
    const now = new Date();

    const [existing] = await db
      .select()
      .from(aiProviderConfigs)
      .where(eq(aiProviderConfigs.userId, userId))
      .limit(1);

    let encryptedApiKey = existing?.encryptedApiKey ?? null;
    let hasApiKey = existing?.hasApiKey ?? false;

    if (body.apiKey !== undefined) {
      if (body.apiKey.length > 0) {
        encryptedApiKey = encryptSecret(body.apiKey, config.AUTH_SECRET);
        hasApiKey = true;
      } else {
        encryptedApiKey = null;
        hasApiKey = false;
      }
    }

    if (existing) {
      await db
        .update(aiProviderConfigs)
        .set({
          enabled: body.enabled,
          provider: body.provider,
          model: body.model,
          baseUrl: body.baseUrl ?? existing.baseUrl,
          encryptedApiKey,
          hasApiKey,
          updatedAt: now
        })
        .where(eq(aiProviderConfigs.id, existing.id));
    } else {
      await db.insert(aiProviderConfigs).values({
        id: generateId("aicfg"),
        userId,
        enabled: body.enabled,
        provider: body.provider,
        model: body.model,
        baseUrl: body.baseUrl ?? "",
        encryptedApiKey,
        hasApiKey,
        createdAt: now,
        updatedAt: now
      });
    }

    return {
      settings: {
        enabled: body.enabled,
        provider: body.provider,
        model: body.model,
        baseUrl: body.baseUrl ?? existing?.baseUrl ?? "",
        hasApiKey,
        configured: Boolean(
          body.enabled && body.model && (hasApiKey || body.provider === "ollama-local")
        )
      }
    };
  });

  app.get("/api/settings/ai/usage", { preHandler: requireAuth }, async (request) => {
    const logs = await db
      .select()
      .from(aiUsageLogs)
      .where(eq(aiUsageLogs.userId, request.authUser!.id))
      .orderBy(desc(aiUsageLogs.createdAt))
      .limit(50);

    const totals = logs.reduce(
      (acc, row) => {
        acc.totalPromptTokens += row.promptTokens;
        acc.totalCompletionTokens += row.completionTokens;
        acc.totalTokens += row.totalTokens;
        acc.requests += 1;
        if (row.succeeded) acc.succeeded += 1;
        return acc;
      },
      {
        requests: 0,
        succeeded: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        totalTokens: 0
      }
    );

    return { totals, logs };
  });

  const close = async (): Promise<void> => {
    await app.close();
    if (!options.queue) {
      await queue.close();
    }
    if (!options.dbConnection) {
      await dbConnection.close();
    }
  };

  return {
    app,
    config,
    dbConnection,
    storage,
    queue,
    close
  };
}
