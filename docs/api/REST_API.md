# WorkerForge REST API Reference

All protected endpoints require an `Authorization: Bearer <token>` header (or `?token=<token>` query string on `GET /api/migrations/:id/export`). Every endpoint validates inputs with Zod and enforces strict project ownership (`project.userId === authUser.id`).

## Authentication

- `POST /api/auth/register` — Register user (`{ email, name, password }`) -> `{ user, token }`
- `POST /api/auth/login` — Authenticate (`{ email, password }`) -> `{ user, token }`
- `POST /api/auth/dev-session` — Local development quick session (disabled when `NODE_ENV=production`)
- `GET /api/auth/me` — Return current authenticated user profile

## Projects & Import

- `POST /api/projects` — Create project (`{ name, description? }`)
- `GET /api/projects` — List authenticated user's projects
- `GET /api/projects/:id` — Retrieve project metadata
- `DELETE /api/projects/:id` — Delete project and purge associated ObjectStorage objects
- `POST /api/projects/:id/upload` — Multipart `file` ZIP upload with traversal & ZIP-bomb protection
- `POST /api/projects/:id/github` — Import HTTPS GitHub repository (`{ repoUrl, branch? }`)
- `GET /api/projects/:id/files` — List scanned project file metadata

## Compatibility Analysis

- `POST /api/projects/:id/analyze` — Enqueue background AST compatibility analysis (`202 Accepted`)
- `GET /api/projects/:id/analysis` — Retrieve latest `AnalysisResult` and deterministic `previewPlan`

## Migrations, Validation & Export

- `POST /api/projects/:id/migrations` — Enqueue migration pipeline (`{ mode: "deterministic" | "ai_assisted", ai? }`)
- `GET /api/projects/:id/migrations` — List migrations for a project
- `GET /api/migrations/:id` — Retrieve migration status, `plan`, `validationResult`, `tasks`, and `exportArtifact`
- `GET /api/migrations/:id/logs` — Retrieve secret-redacted pipeline transformation logs
- `GET /api/migrations/:id/diff` — Retrieve per-file unified source diffs (`FileDiffEntry[]`)
- `POST /api/migrations/:id/validate` — Re-run isolated sandbox Wrangler validation on exported artifact
- `GET /api/migrations/:id/export` — Download validated Cloudflare Workers ZIP bundle (`application/zip`)

## Optional AI Settings

- `GET /api/settings/ai` — Retrieve AI configuration status (never returns raw API keys)
- `PUT /api/settings/ai` — Update optional AI configuration (encrypts API key at rest via AES-256-GCM)
- `GET /api/settings/ai/providers` — List supported vendor-agnostic provider adapters
- `GET /api/settings/ai/usage` — Retrieve AI token consumption logs
