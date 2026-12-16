import type { FastifyReply, FastifyRequest } from "fastify";
import { verifyAuthToken } from "@workerforge/shared";
import {
  eq,
  and,
  projects,
  users,
  type WorkerForgeDb
} from "@workerforge/database";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

export function makeRequireAuth(db: WorkerForgeDb, authSecret: string) {
  return async function requireAuth(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const authHeader = request.headers.authorization;
    let token: string | undefined;

    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.slice("Bearer ".length).trim();
    } else if (
      typeof (request.query as Record<string, unknown> | undefined)?.token === "string"
    ) {
      // Permitted for direct browser download links (e.g., ZIP export)
      token = (request.query as Record<string, string>).token;
    }

    if (!token) {
      await reply.code(401).send({
        error: "UNAUTHORIZED",
        message: "Missing authentication token"
      });
      return;
    }

    const verified = verifyAuthToken(token, authSecret);
    if (!verified) {
      await reply.code(401).send({
        error: "INVALID_TOKEN",
        message: "Invalid or expired authentication token"
      });
      return;
    }

    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name
      })
      .from(users)
      .where(eq(users.id, verified.sub))
      .limit(1);

    if (!user) {
      await reply.code(401).send({
        error: "USER_NOT_FOUND",
        message: "Authenticated user no longer exists"
      });
      return;
    }

    request.authUser = user;
  };
}

export async function getOwnedProject(
  db: WorkerForgeDb,
  projectId: string,
  userId: string
) {
  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);

  return project ?? null;
}
