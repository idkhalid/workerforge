# WorkerForge

> Universal Web-to-Cloudflare Workers Migration Platform (v0.2.0)  
> **Deterministic-First + Optional AI**

WorkerForge imports existing web projects (via ZIP archive upload or GitHub repository URL), performs AST-driven language, framework, dependency, and runtime compatibility analysis, generates an actionable migration plan, transforms compatible code into a Cloudflare Workers project, validates the output with Wrangler inside an isolated sandbox, and exports a ready-to-deploy ZIP archive with unified diffs and a migration report.

## Core Design Principles

1. **AI-Independent Core**: Every scanning, analysis, planning, deterministic AST migration, Wrangler validation, and ZIP export workflow operates with **zero AI API keys** (`AI_ENABLED=false`).
2. **Optional AI Assistance**: When configured, AI enhances semantic transformations (such as complex PHP business logic) via structured patches validated by the same AST patch validator and Wrangler build validator.
3. **Honest Compatibility Reporting**: Unsupported runtime APIs (raw sockets, arbitrary local filesystem mutations, unmapped PHP extensions) are explicitly flagged with line/file evidence and concrete remediation strategies—never silently ignored or replaced with guessed business logic.

## Monorepo Structure

- `apps/web` — Developer-focused Next.js App Router dashboard (Tailwind CSS + shadcn/ui patterns)
- `apps/api` — Fastify REST API with Zod validation, authentication, ownership checks, and rate limiting
- `apps/worker` — BullMQ background migration worker (with automatic zero-daemon local queue fallback)
- `packages/core` — Core pipeline (`scanner`, `analyzer`, `planner`, `transformer`, `validator`, `exporter`) — has **no runtime dependency** on `packages/ai`
- `packages/parsers` — Babel (JS/TS), Tree-sitter PHP, `parse5` (HTML), PostCSS (CSS), and SQL AST parsers
- `packages/adapters` — Extensible framework adapters (`static`, `vanilla-js`, `php-native`, `node`, `express`, `react`, `vue`, `laravel`)
- `packages/target-workers` — Cloudflare Workers project, bindings, and `wrangler.jsonc` generator
- `packages/ai` — Optional AI provider abstraction, prompt-injection defense, structured patch validator, and orchestrator
- `packages/shared` — Shared TypeScript types, Zod schemas, path/ZIP security guards, secret redaction, and diff engine
- `packages/config` — Typed environment configuration
- `infrastructure/database` — Drizzle ORM PostgreSQL schema (supports `node-postgres` and embedded WASM PostgreSQL via `@electric-sql/pglite`)
- `infrastructure/storage` — S3-compatible object storage (`@aws-sdk/client-s3`) and local object storage driver
- `infrastructure/sandbox` — Isolated build & Wrangler validation runner (Docker container sandbox + isolated clean-env process fallback)
- `infrastructure/docker` — Docker Compose stack for PostgreSQL 16, Redis 7, and MinIO

## Quick Start

```bash
# 1. Install workspace dependencies
pnpm install

# 2. Copy environment configuration (works out of the box with embedded PGlite + local storage, no AI key required)
cp .env.example .env

# 3. Build all workspace packages
pnpm build

# 4. Run full Vitest suite (unit, integration, and Wrangler E2E tests)
pnpm test

# 5. Start API, Worker, and Web Dashboard
pnpm dev
```

To run with external PostgreSQL, Redis, and MinIO via Docker:

```bash
docker compose -f infrastructure/docker/docker-compose.yml up -d
```
