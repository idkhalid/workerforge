# WorkerForge Architecture Overview

## 1. Monorepo Boundaries

WorkerForge separates parsing, compatibility analysis, deterministic transformation, optional AI orchestration, Cloudflare Workers generation, and isolated sandbox validation into independent packages:

```text
apps/
  web/                Next.js App Router dashboard (client UI, communicates via REST)
  api/                Fastify HTTP API (auth, ownership, uploads, job dispatch)
  worker/             BullMQ background queue processor (with local async fallback)
packages/
  config/             Zod-validated environment loader (AI strictly optional)
  shared/             Domain types, Zod schemas, path/ZIP guards, secret redaction, unified diff
  parsers/            Language AST parsers (Babel JS/TS, Tree-sitter PHP, parse5 HTML, PostCSS, SQL)
  adapters/           FrameworkAdapter implementations (static, vanilla-js, php-native, node, express, react, vue, laravel)
  target-workers/     Cloudflare Workers project & wrangler.jsonc generator
  core/               Migration pipeline (scanner -> analyzer -> planner -> transformer -> validator -> exporter)
  ai/                 Optional AI providers, prompt-injection defense, and structured patch validator
infrastructure/
  database/           Drizzle ORM PostgreSQL schema (node-postgres + embedded PGlite)
  storage/            S3-compatible object storage + local object storage driver
  sandbox/            Isolated Docker container & clean-env process Wrangler validator
  docker/             Docker Compose stack (PostgreSQL 16, Redis 7, MinIO)
```

## 2. AI Decoupling Rule

`@workerforge/core` **never** imports `@workerforge/ai`. Instead, `@workerforge/shared` defines the `OptionalAIService` interface. When AI mode is disabled or unconfigured, `@workerforge/core` executes with `aiService = undefined` and performs 100% deterministic AST transformations and honest compatibility reporting.

## 3. Data Storage Separation

PostgreSQL stores relational metadata, compatibility reports, plans, diffs, task logs, and encrypted provider settings. Binary ZIP uploads, extracted source snapshots, and exported Workers ZIP bundles are stored exclusively in `ObjectStorage` (`@workerforge/storage`), referenced via `artifacts` and `project_files.storage_key`.
