import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} from "@aws-sdk/client-s3";
import fs from "node:fs/promises";
import path from "node:path";
import { sanitizeRelativePath } from "@workerforge/shared";
import type { AppConfig } from "@workerforge/config";

export interface ObjectStorage {
  readonly driver: "s3" | "local";
  putObject(key: string, body: Buffer | Uint8Array | string, contentType?: string): Promise<void>;
  getObject(key: string): Promise<Buffer>;
  getObjectText(key: string): Promise<string>;
  deleteObject(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export class LocalObjectStorage implements ObjectStorage {
  public readonly driver = "local" as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafePath(key: string): string {
    const cleanKey = sanitizeRelativePath(key);
    const target = path.resolve(this.rootDir, cleanKey);
    const relative = path.relative(this.rootDir, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Storage key escapes root directory: ${key}`);
    }
    return target;
  }

  async putObject(
    key: string,
    body: Buffer | Uint8Array | string,
    _contentType?: string
  ): Promise<void> {
    const filePath = this.resolveSafePath(key);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const data = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
    await fs.writeFile(filePath, data);
  }

  async getObject(key: string): Promise<Buffer> {
    const filePath = this.resolveSafePath(key);
    return fs.readFile(filePath);
  }

  async getObjectText(key: string): Promise<string> {
    const buf = await this.getObject(key);
    return buf.toString("utf8");
  }

  async deleteObject(key: string): Promise<void> {
    const filePath = this.resolveSafePath(key);
    await fs.rm(filePath, { force: true });
  }

  async exists(key: string): Promise<boolean> {
    const filePath = this.resolveSafePath(key);
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }
}

export class S3ObjectStorage implements ObjectStorage {
  public readonly driver = "s3" as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(params: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  }) {
    this.bucket = params.bucket;
    this.client = new S3Client({
      endpoint: params.endpoint,
      region: params.region,
      forcePathStyle: params.forcePathStyle,
      credentials: {
        accessKeyId: params.accessKeyId,
        secretAccessKey: params.secretAccessKey
      }
    });
  }

  async putObject(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType = "application/octet-stream"
  ): Promise<void> {
    const cleanKey = sanitizeRelativePath(key);
    const payload = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: cleanKey,
        Body: payload,
        ContentType: contentType
      })
    );
  }

  async getObject(key: string): Promise<Buffer> {
    const cleanKey = sanitizeRelativePath(key);
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: cleanKey
      })
    );
    if (!response.Body) {
      throw new Error(`Empty object body returned for key: ${cleanKey}`);
    }
    const bytes = await response.Body.transformToByteArray();
    return Buffer.from(bytes);
  }

  async getObjectText(key: string): Promise<string> {
    const buf = await this.getObject(key);
    return buf.toString("utf8");
  }

  async deleteObject(key: string): Promise<void> {
    const cleanKey = sanitizeRelativePath(key);
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: cleanKey
      })
    );
  }

  async exists(key: string): Promise<boolean> {
    const cleanKey = sanitizeRelativePath(key);
    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: cleanKey
        })
      );
      return true;
    } catch {
      return false;
    }
  }
}

export function createObjectStorage(config: AppConfig): ObjectStorage {
  if (config.STORAGE_DRIVER === "s3") {
    return new S3ObjectStorage({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      bucket: config.S3_BUCKET,
      accessKeyId: config.S3_ACCESS_KEY_ID,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY,
      forcePathStyle: config.S3_FORCE_PATH_STYLE
    });
  }
  return new LocalObjectStorage(config.STORAGE_LOCAL_DIR);
}
