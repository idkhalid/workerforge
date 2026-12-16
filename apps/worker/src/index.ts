import { Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import net from "node:net";
import type { AppConfig } from "@workerforge/config";

export type WorkerJobPayload =
  | {
      type: "analyze_project";
      projectId: string;
      analysisId: string;
      userId: string;
    }
  | {
      type: "run_migration";
      projectId: string;
      migrationId: string;
      userId: string;
    }
  | {
      type: "validate_migration";
      projectId: string;
      migrationId: string;
      userId: string;
    };

export type WorkerJobHandler = (payload: WorkerJobPayload) => Promise<void>;

export interface JobQueueService {
  readonly driver: "bullmq" | "local";
  enqueue(payload: WorkerJobPayload): Promise<string>;
  registerHandler(handler: WorkerJobHandler): void;
  waitForIdle(): Promise<void>;
  close(): Promise<void>;
}

export const WORKERFORGE_QUEUE_NAME = "workerforge-jobs";

async function isRedisReachable(redisUrl: string, timeoutMs = 800): Promise<boolean> {
  try {
    const parsed = new URL(redisUrl);
    const host = parsed.hostname || "127.0.0.1";
    const port = parsed.port ? Number(parsed.port) : 6379;
    return await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.end();
        resolve(true);
      });
      socket.once("error", () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(false);
      });
    });
  } catch {
    return false;
  }
}

export class LocalAsyncJobQueue implements JobQueueService {
  public readonly driver = "local" as const;
  private handler: WorkerJobHandler | null = null;
  private activeTasks = new Set<Promise<void>>();
  private counter = 0;

  registerHandler(handler: WorkerJobHandler): void {
    this.handler = handler;
  }

  async enqueue(payload: WorkerJobPayload): Promise<string> {
    const jobId = `local_job_${++this.counter}_${Date.now()}`;
    const handler = this.handler;
    if (!handler) {
      throw new Error("No job handler registered on LocalAsyncJobQueue");
    }
    const execution = Promise.resolve()
      .then(() => handler(payload))
      .catch((err) => {
        console.error(`[WorkerForge LocalQueue] Job ${jobId} failed:`, err);
      })
      .finally(() => {
        this.activeTasks.delete(execution);
      });

    this.activeTasks.add(execution);
    return jobId;
  }

  async waitForIdle(): Promise<void> {
    while (this.activeTasks.size > 0) {
      await Promise.allSettled([...this.activeTasks]);
    }
  }

  async close(): Promise<void> {
    await this.waitForIdle();
  }
}

export class BullMqJobQueue implements JobQueueService {
  public readonly driver = "bullmq" as const;
  private readonly queueConnection: Redis;
  private readonly queue: Queue<WorkerJobPayload>;
  private workerConnection: Redis | null = null;
  private worker: Worker<WorkerJobPayload> | null = null;
  private readonly redisUrl: string;

  constructor(redisUrl: string) {
    this.redisUrl = redisUrl;
    this.queueConnection = new Redis(redisUrl, {
      maxRetriesPerRequest: null
    });
    this.queue = new Queue<WorkerJobPayload>(WORKERFORGE_QUEUE_NAME, {
      connection: this.queueConnection as never
    });
  }

  registerHandler(handler: WorkerJobHandler): void {
    if (this.worker) return;
    this.workerConnection = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null
    });
    this.worker = new Worker<WorkerJobPayload>(
      WORKERFORGE_QUEUE_NAME,
      async (job: Job<WorkerJobPayload>) => {
        await handler(job.data);
      },
      {
        connection: this.workerConnection as never,
        concurrency: 2
      }
    );
  }

  async enqueue(payload: WorkerJobPayload): Promise<string> {
    const job = await this.queue.add(payload.type, payload, {
      removeOnComplete: 100,
      removeOnFail: 200
    });
    return job.id ?? `bull_${Date.now()}`;
  }

  async waitForIdle(): Promise<void> {
    for (let i = 0; i < 120; i++) {
      const counts = await this.queue.getJobCounts("waiting", "active", "delayed");
      if ((counts.waiting ?? 0) + (counts.active ?? 0) + (counts.delayed ?? 0) === 0) {
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async close(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
    }
    if (this.workerConnection) {
      await this.workerConnection.quit();
    }
    await this.queue.close();
    await this.queueConnection.quit();
  }
}

export async function createJobQueueService(
  config: Pick<AppConfig, "QUEUE_DRIVER" | "REDIS_URL">
): Promise<JobQueueService> {
  if (config.QUEUE_DRIVER === "local") {
    return new LocalAsyncJobQueue();
  }
  if (config.QUEUE_DRIVER === "bullmq") {
    return new BullMqJobQueue(config.REDIS_URL);
  }
  // auto mode: connect to BullMQ + Redis if reachable, otherwise fall back cleanly to in-process async queue
  const reachable = await isRedisReachable(config.REDIS_URL);
  if (reachable) {
    return new BullMqJobQueue(config.REDIS_URL);
  }
  return new LocalAsyncJobQueue();
}
