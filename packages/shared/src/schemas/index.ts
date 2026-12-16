import { z } from "zod";

export const MigrationModeSchema = z.enum(["deterministic", "ai_assisted"]);

export const MigrationConfigSchema = z.object({
  mode: MigrationModeSchema.default("deterministic"),
  ai: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.string().trim().max(64).optional(),
      model: z.string().trim().max(128).optional()
    })
    .optional()
});

export const RegisterUserSchema = z.object({
  email: z.string().email().max(255),
  name: z.string().trim().min(1).max(120),
  password: z.string().min(8).max(128)
});

export const LoginUserSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128)
});

export const CreateProjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Project name is required")
    .max(120, "Project name must be under 120 characters"),
  description: z.string().trim().max(500).optional().default("")
});

export const GithubImportSchema = z.object({
  repoUrl: z
    .string()
    .url()
    .refine(
      (val) => {
        try {
          const parsed = new URL(val);
          return (
            parsed.protocol === "https:" &&
            (parsed.hostname === "github.com" ||
              parsed.hostname === "www.github.com")
          );
        } catch {
          return false;
        }
      },
      { message: "Only HTTPS github.com repository URLs are permitted" }
    ),
  branch: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._/-]{1,120}$/, "Invalid branch or ref name")
    .optional()
});

export const StartMigrationSchema = z.object({
  mode: MigrationModeSchema.default("deterministic"),
  ai: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.string().trim().max(64).optional(),
      model: z.string().trim().max(128).optional()
    })
    .optional()
});

export const UpdateAISettingsSchema = z.object({
  enabled: z.boolean(),
  provider: z.string().trim().max(64).default("openai-compatible"),
  model: z.string().trim().max(128).default(""),
  baseUrl: z
    .string()
    .trim()
    .max(512)
    .optional()
    .refine(
      (val) => !val || val.startsWith("https://") || val.startsWith("http://127.0.0.1") || val.startsWith("http://localhost"),
      "AI baseUrl must use HTTPS (or localhost for local models)"
    ),
  apiKey: z.string().trim().max(512).optional()
});

export const AIStructuredPatchSchema = z.object({
  targetFile: z.string().min(1).max(512),
  transformedCode: z.string(),
  explanation: z.string().min(1),
  unresolvedBehaviors: z.array(z.string()).default([]),
  complete: z.boolean()
});
