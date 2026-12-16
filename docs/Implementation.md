# WorkerForge — Implementation Guide

> Universal Web-to-Cloudflare Workers Migration Platform  
> Version: 0.2.0  
> Status: Initial Implementation  
> Architecture: Modular Monorepo  
> Migration Engine: Deterministic-First + Optional AI

---

# 1. Project Overview

WorkerForge is a universal web application migration platform that converts existing web projects into Cloudflare Workers-compatible applications.

Supported input methods:

- ZIP file uploads.
- GitHub repository imports.

Supported source technologies:

- HTML, CSS, JavaScript, TypeScript.
- PHP Native.
- Node.js.
- Express.js.
- React.
- Vue.
- Laravel.
- Other frameworks through an extensible adapter architecture.

WorkerForge analyzes the source project, detects its architecture and dependencies, generates a migration plan, transforms compatible code, validates the output, and exports a Cloudflare Workers-ready project.

## Core Principle

WorkerForge must work independently of AI.

AI is an optional enhancement, not a requirement.

The platform must provide two migration modes:

1. **Non-AI Mode:** Deterministic AST-based transformation and predefined migration rules.
2. **AI-Assisted Mode:** Deterministic transformation combined with optional AI-assisted semantic migration.

Both modes must share the same Migration Core, adapters, validation pipeline, and export system.

No feature that is essential to basic project scanning, analysis, static migration, or Workers generation may require an AI API key.

---

# 2. Development Objectives

Build a functional MVP with:

1. ZIP project import.
2. GitHub repository import.
3. Automatic language and framework detection.
4. Dependency and architecture analysis.
5. Compatibility reporting.
6. Migration planning.
7. Deterministic AST transformations.
8. Optional AI-assisted transformations.
9. Cloudflare Workers project generation.
10. Build and runtime validation.
11. Migration logs and source diffs.
12. ZIP export.

The platform must remain functional when AI is disabled, unavailable, or not configured.

---

# 3. Technology Stack

| Component | Technology |
|---|---|
| Frontend | Next.js App Router |
| Language | TypeScript |
| Styling | Tailwind CSS |
| UI | shadcn/ui |
| Backend API | Fastify |
| Database | PostgreSQL |
| ORM | Drizzle ORM |
| Queue | BullMQ |
| Queue Storage | Redis |
| Object Storage | S3-compatible |
| JavaScript Parser | Babel |
| PHP Parser | Tree-sitter PHP |
| HTML Parser | parse5 |
| CSS Parser | PostCSS |
| Testing | Vitest |
| Runtime Target | Cloudflare Workers |
| Build Validation | Wrangler |
| Monorepo | pnpm + Turborepo |
| Sandbox | Isolated Docker containers |

AI providers must be optional and interchangeable.

Do not make any specific AI vendor a mandatory dependency.

---

# 4. Repository Architecture

Use pnpm workspace and Turborepo.

```text
workerforge/
├── apps/
│   ├── web/
│   ├── api/
│   └── worker/
│
├── packages/
│   ├── core/
│   │   ├── scanner/
│   │   ├── analyzer/
│   │   ├── planner/
│   │   ├── transformer/
│   │   ├── validator/
│   │   └── exporter/
│   │
│   ├── parsers/
│   │   ├── javascript/
│   │   ├── typescript/
│   │   ├── php/
│   │   ├── html/
│   │   ├── css/
│   │   └── sql/
│   │
│   ├── adapters/
│   │   ├── static/
│   │   ├── vanilla-js/
│   │   ├── node/
│   │   ├── php-native/
│   │   ├── express/
│   │   ├── laravel/
│   │   ├── react/
│   │   └── vue/
│   │
│   ├── ai/
│   │   ├── providers/
│   │   ├── prompts/
│   │   ├── orchestrator/
│   │   └── patch-validator/
│   │
│   ├── target-workers/
│   │   ├── templates/
│   │   ├── bindings/
│   │   ├── runtime/
│   │   └── generator/
│   │
│   ├── shared/
│   │   ├── types/
│   │   ├── schemas/
│   │   └── utils/
│   │
│   └── config/
│
├── infrastructure/
│   ├── docker/
│   ├── database/
│   ├── storage/
│   └── sandbox/
│
├── docs/
│   ├── architecture/
│   ├── migration-rules/
│   ├── adapters/
│   └── api/
│
├── tests/
│   ├── fixtures/
│   ├── integration/
│   └── e2e/
│
├── turbo.json
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.base.json
├── .env.example
├── .gitignore
└── README.md
```

Keep parsing, analysis, transformation, AI integration, and validation independent.

The AI package must not be imported as a mandatory runtime dependency by the core migration engine.

---

# 5. Migration Architecture

Implement the following architecture:

```text
             SOURCE PROJECT
                    |
                    v
              PROJECT SCANNER
                    |
                    v
                AST PARSERS
                    |
                    v
           COMPATIBILITY ANALYZER
                    |
                    v
             MIGRATION PLANNER
                    |
                    v
          DETERMINISTIC ENGINE
                    |
           +--------+--------+
           |                 |
           v                 v
      RULE-BASED         OPTIONAL AI
      TRANSFORMER        TRANSFORMER
           |                 |
           +--------+--------+
                    |
                    v
              PATCH VALIDATOR
                    |
                    v
             WORKERS GENERATOR
                    |
                    v
             BUILD VALIDATOR
                    |
                    v
               ZIP EXPORT
```

The Deterministic Engine is always available.

The AI Transformer is activated only when AI mode is enabled and a valid provider is configured.

---

# 6. Migration Modes

Implement two primary migration modes.

## 6.1 Non-AI Mode

This mode must work without:

- AI API keys.
- External AI providers.
- AI network requests.
- AI-generated transformations.

Use:

- AST parsing.
- Static analysis.
- Deterministic transformation rules.
- Compatibility mappings.
- Template generation.
- Dependency analysis.
- Rule-based validation.

Examples:

- HTML to Workers Static Assets.
- CSS asset migration.
- JavaScript compatibility analysis.
- Static route mapping.
- Basic PHP transformations with implemented rules.
- Workers configuration generation.
- Database and filesystem compatibility detection.

When a transformation cannot be safely performed, return a structured issue requiring manual migration.

Do not generate guessed business logic.

## 6.2 AI-Assisted Mode

This mode combines deterministic transformations with AI assistance.

AI may handle:

- Complex PHP-to-JavaScript semantic migration.
- Business logic adaptation.
- Complex route transformations.
- Database query adaptation.
- Authentication and session migration.
- Unsupported dependency replacement suggestions.
- Repairing generated code.

AI must not replace the deterministic engine.

Always execute deterministic transformations first when applicable.

AI must only handle tasks explicitly marked as requiring semantic migration.

## 6.3 Mode Configuration

Provide a project-level migration setting:

```ts
type MigrationMode =
  | "deterministic"
  | "ai_assisted";

interface MigrationConfig {
  mode: MigrationMode;

  ai?: {
    enabled: boolean;
    provider?: string;
    model?: string;
  };
}
```

Expected behavior:

| Situation | Behavior |
|---|---|
| AI disabled | Deterministic migration |
| AI not configured | Deterministic migration |
| AI configured | AI-assisted migration available |
| AI provider unavailable | Continue without AI where possible |
| AI request fails | Retry within limits, then report |
| AI output invalid | Reject patch |
| AI output incomplete | Mark for review |
| Unsupported source | Report limitation |

AI failures must never silently corrupt a migration.

---

# 7. Core Migration Pipeline

Implement these stages:

1. Project Import.
2. Safe Source Extraction.
3. Project Scanner.
4. Language Detection.
5. Framework Detection.
6. Dependency Analysis.
7. AST Analysis.
8. Compatibility Analysis.
9. Migration Planner.
10. Deterministic Transformation.
11. Optional AI Transformation.
12. Patch Validation.
13. Workers Project Generation.
14. Sandbox Build.
15. Wrangler Validation.
16. Migration Report.
17. ZIP Export.

Each stage must return structured results.

All stages must be independently testable.

Do not silently skip failures.

---

# 8. Parser Architecture

Use language-specific parsers.

| Language | Parser |
|---|---|
| JavaScript | Babel |
| TypeScript | Babel |
| PHP | Tree-sitter PHP |
| HTML | parse5 |
| CSS | PostCSS |
| SQL | SQL parser / dialect analyzer |
| JSON | Native JSON parser |

Parsers must produce normalized analysis data where practical.

Preserve source locations, file paths, and transformation metadata.

Do not use regex as the primary method for structural code transformation.

Regex may be used for simple text detection, but not as a replacement for AST analysis.

---

# 9. Framework Adapter System

Implement an extensible adapter interface.

```ts
interface FrameworkAdapter {
  id: string;
  name: string;

  detect(
    project: ProjectContext
  ): Promise<DetectionResult>;

  analyze(
    project: ProjectContext
  ): Promise<AnalysisResult>;

  plan(
    project: ProjectContext
  ): Promise<MigrationPlan>;

  transform(
    project: ProjectContext,
    plan: MigrationPlan
  ): Promise<TransformationResult>;

  validate(
    project: ProjectContext
  ): Promise<ValidationResult>;
}
```

Each adapter must define:

- Detection rules.
- Supported features.
- Unsupported features.
- Dependencies.
- Deterministic transformations.
- Optional AI transformation opportunities.
- Runtime requirements.
- Validation rules.

### Adapter Priorities

P0:
- Static HTML.
- CSS.
- Vanilla JavaScript.

P1:
- PHP Native.
- Basic Node.js.

P2:
- Express.js.
- React.
- Vue.

P3:
- Laravel.
- Next.js.

Universal architecture is mandatory, but complete support for every framework is not an MVP requirement.

---

# 10. PHP Migration

PHP migration must support both deterministic and AI-assisted strategies.

Use PHP AST analysis to identify:

- Functions.
- Classes.
- Namespaces.
- Imports.
- Superglobals.
- Database operations.
- Sessions.
- Filesystem operations.
- Templates.
- Embedded HTML.
- PHP extensions.

### Deterministic PHP Mappings

| PHP Feature | Target |
|---|---|
| `$_GET` | URLSearchParams |
| `$_POST` | Request.formData() / JSON |
| `$_SERVER` | Request metadata |
| `header()` | Response headers |
| `json_encode()` | JSON.stringify() |
| Basic conditionals | JavaScript conditionals |
| Basic loops | JavaScript loops |
| Simple functions | JavaScript functions |

### Context-dependent mappings

| PHP Feature | Strategy |
|---|---|
| PDO | D1 / Hyperdrive |
| mysqli | Database migration |
| $_SESSION | Cookie / Durable Objects strategy |
| move_uploaded_file | R2 |
| Local filesystem | R2 or alternative |

These features must not be treated as simple one-to-one replacements.

### Deterministic Mode

If a PHP construct has an implemented and tested transformation rule, convert it.

If no reliable rule exists:

- Preserve the original source.
- Generate a compatibility issue.
- Explain the unsupported behavior.
- Mark the file as requiring manual migration.

### AI-Assisted Mode

AI may transform semantic PHP constructs that deterministic rules cannot safely handle.

All generated changes must pass patch validation.

---

# 11. AI Provider Architecture

The AI system must be completely optional.

Implement a provider abstraction:

```ts
interface AIProvider {
  id: string;
  name: string;

  isAvailable(): Promise<boolean>;

  generateMigration(
    task: MigrationTask
  ): Promise<AIMigrationResult>;
}
```

The core engine must depend on an optional AI service interface rather than importing provider implementations directly.

### Provider Requirements

- Configurable provider.
- Configurable model.
- API key management.
- Structured output.
- Timeout handling.
- Retry handling.
- Token usage tracking.
- Error handling.
- Provider health checking.

### AI Security

AI must:

1. Receive specific migration tasks.
2. Receive only necessary source context.
3. Treat source code as untrusted data.
4. Never receive production secrets.
5. Return structured patches.
6. Never execute generated code.
7. Never write arbitrary files.
8. Provide migration explanations.
9. Identify unresolved behavior.
10. Respect configured resource limits.

Reject invalid patches.

Use bounded retries.

Do not create infinite AI repair loops.

### Environment Configuration

```env
AI_ENABLED=false

AI_PROVIDER=
AI_MODEL=
AI_API_KEY=
AI_BASE_URL=
```

The application must start and operate without these variables.

Do not require AI configuration during initial setup.

---

# 12. Cloudflare Workers Generator

Generate Workers-compatible projects.

Target structure:

```text
converted-project/
├── src/
│   ├── index.ts
│   ├── router/
│   ├── handlers/
│   ├── middleware/
│   ├── services/
│   └── lib/
│
├── public/
│   ├── index.html
│   ├── assets/
│   ├── css/
│   └── js/
│
├── migrations/
├── tests/
├── wrangler.jsonc
├── package.json
├── tsconfig.json
├── .dev.vars.example
├── MIGRATION_REPORT.md
└── README.md
```

Only generate components required by the migrated application.

### Runtime Requirements

- Cloudflare Workers runtime.
- Fetch-compatible Request and Response APIs.
- Static Assets.
- Workers bindings.
- Compatible npm dependencies.
- Correct Wrangler configuration.

Avoid unsupported Node.js-specific APIs.

Generate database bindings only when required.

Never invent database IDs or production credentials.

---

# 13. Database and Storage Mapping

| Source | Target |
|---|---|
| MySQL | D1 or Hyperdrive |
| PostgreSQL | Hyperdrive |
| Local file storage | R2 |
| Session storage | Cookie strategy / Durable Objects |
| Redis | External Redis or alternative |

Database migration must include:

- Schema analysis.
- SQL dialect compatibility.
- Query compatibility.
- Data type mapping.
- Index analysis.
- Migration scripts where possible.
- Manual migration warnings where necessary.

Do not automatically migrate production data.

---

# 14. Dashboard Requirements

Build a developer-focused dashboard.

Avoid generic template-looking interfaces.

Main pages:

1. Dashboard.
2. Projects.
3. New Migration.
4. Project Analysis.
5. Compatibility Report.
6. Migration Configuration.
7. Migration Progress.
8. Source Diff.
9. Validation Results.
10. Export.
11. Settings.

### Migration Configuration UI

Provide a migration mode selector:

**Deterministic Mode**

- No AI API required.
- AST-based transformations.
- Rule-based conversion.
- Manual review for unsupported features.

**AI-Assisted Mode**

- AST-based transformations.
- Optional AI semantic migration.
- Provider configuration.
- AI usage tracking.
- Patch review.

AI settings must be independent of project import and analysis.

Users must be able to run the entire supported non-AI workflow without visiting AI settings.

### Compatibility Report

Classify issues as:

- Compatible.
- Requires Migration.
- Unsupported.

Each issue must contain:

- File path.
- Detected feature.
- Severity.
- Explanation.
- Suggested solution.
- Deterministic migration availability.
- AI migration availability.

Never invent compatibility percentages.

---

# 15. Backend API

Implement:

| Method | Endpoint |
|---|---|
| POST | `/api/projects` |
| POST | `/api/projects/:id/upload` |
| POST | `/api/projects/:id/github` |
| POST | `/api/projects/:id/analyze` |
| GET | `/api/projects/:id/analysis` |
| POST | `/api/projects/:id/migrations` |
| GET | `/api/migrations/:id` |
| GET | `/api/migrations/:id/logs` |
| GET | `/api/migrations/:id/diff` |
| POST | `/api/migrations/:id/validate` |
| GET | `/api/migrations/:id/export` |
| GET | `/api/settings/ai` |
| PUT | `/api/settings/ai` |
| GET | `/api/settings/ai/providers` |

Use Zod for request and response validation.

Implement proper authentication and project ownership checks.

Use background jobs for long-running operations.

---

# 16. Database Architecture

Use PostgreSQL and Drizzle ORM.

Initial tables:

```text
users
projects
project_files
analyses
migrations
migration_tasks
artifacts
ai_provider_configs
ai_usage_logs
```

Store:

- User information.
- Project metadata.
- Analysis results.
- Migration plans.
- Job status.
- Task status.
- Artifact references.
- Optional AI configuration.
- AI usage statistics.

Never store complete ZIP archives or large source files directly in PostgreSQL.

Use object storage.

AI configuration must allow users to use deterministic mode without having any provider records.

Store API credentials securely and never return raw credentials through API responses.

---

# 17. Security Requirements

Implement:

- ZIP traversal protection.
- ZIP bomb protection.
- Strict path validation.
- Project isolation.
- Authentication and authorization.
- Rate limiting.
- Request size limits.
- Secret redaction.
- AI prompt injection protection.
- Isolated build execution.
- CPU and memory limits.
- Execution timeouts.
- Restricted outbound network access.
- Artifact expiration.

Never execute user-provided code inside the main API process.

Never expose credentials to the sandbox.

Never provide Cloudflare deployment credentials to migration processes.

---

# 18. Testing Strategy

Use Vitest.

Create fixture projects:

```text
tests/fixtures/
├── static-html/
├── vanilla-js/
├── php-simple/
├── php-database/
├── php-session/
├── node-basic/
└── unsupported-features/
```

### Deterministic Tests

Test:

- AST parsing.
- PHP mappings.
- JavaScript compatibility.
- Static asset migration.
- Route generation.
- Workers configuration.
- Database detection.
- Unsupported feature detection.

### AI Tests

AI tests must use mocked providers for unit and integration testing.

Test:

- Provider availability.
- Structured output validation.
- Invalid patches.
- Timeout handling.
- Retry limits.
- Provider failure fallback.
- AI-disabled execution.

Live provider tests must be optional and must not be required for the normal test suite.

### End-to-End Tests

Test both modes independently:

1. Import project.
2. Analyze project.
3. Generate migration plan.
4. Execute deterministic migration.
5. Validate output.
6. Export ZIP.
7. Run exported project using Wrangler.

Repeat using AI-assisted mode with a mocked AI provider.

A successful migration must be based on actual validation, not file generation alone.

---

# 19. Implementation Phases

## Phase 1 — Foundation

- Initialize monorepo.
- Configure pnpm and Turborepo.
- Initialize Next.js.
- Initialize Fastify.
- Configure PostgreSQL.
- Configure Drizzle.
- Configure Redis.
- Configure object storage.
- Implement authentication.
- Implement project management.

Deliverable: Working application foundation.

## Phase 2 — Import & Scanner

- ZIP upload.
- GitHub import.
- Safe extraction.
- File scanner.
- Language detection.
- Framework detection.
- Dependency detection.

Deliverable: Functional project scanner.

## Phase 3 — Compatibility Analyzer

- AST parsing.
- Runtime compatibility analysis.
- Dependency compatibility.
- Unsupported API detection.
- Compatibility report.
- Migration planning.

Deliverable: Structured migration analysis.

## Phase 4 — Deterministic Migration

This phase must not require AI.

- HTML migration.
- CSS migration.
- JavaScript migration.
- Static asset mapping.
- Basic routing.
- Workers project generation.
- Wrangler configuration.

Deliverable: Functional non-AI static converter.

## Phase 5 — Backend Migration

- PHP parser integration.
- PHP compatibility rules.
- Basic PHP-to-JavaScript transformation.
- Basic Node.js migration.
- Database analysis.
- Session detection.
- Filesystem detection.

Deliverable: Deterministic backend migration with explicit limitations.

## Phase 6 — Optional AI Integration

- AI provider abstraction.
- Provider configuration.
- AI settings UI.
- Semantic transformation.
- Structured patch generation.
- Patch validation.
- AI usage tracking.
- Failure fallback.

Deliverable: Optional AI-assisted migration.

## Phase 7 — Validation & Export

- Isolated build execution.
- Wrangler validation.
- Unit testing.
- Integration testing.
- Migration logs.
- Source diff.
- ZIP export.

Deliverable: Complete MVP.

---

# 20. MVP Acceptance Criteria

WorkerForge v0.2 is complete when:

- ZIP import works.
- GitHub import works.
- Project scanning works.
- Language detection works.
- Framework detection works for implemented adapters.
- Compatibility analysis works.
- Migration planning works.
- Static HTML/CSS/JS migration works.
- Basic PHP migration rules work.
- Workers project generation works.
- Wrangler validation works in an isolated environment.
- Source diffs are available.
- Migration logs are available.
- ZIP export works.
- AI is optional.
- The application works without an AI API key.
- AI-assisted migration works when configured.
- AI failures do not break deterministic migration.
- Both migration modes have independent tests.
- Security checks pass.

Unsupported features must be reported rather than silently ignored.

---

# 21. Development Rules

1. Use TypeScript strict mode.
2. Maintain modular architecture.
3. Avoid unnecessary abstractions.
4. Do not over-engineer the MVP.
5. Do not duplicate business logic.
6. Use shared types and schemas.
7. Validate external inputs.
8. Keep framework adapters independent.
9. Prefer deterministic transformations.
10. AI must remain optional.
11. Never make AI initialization mandatory.
12. Never fake backend functionality.
13. Never use mock data as real migration results.
14. Write tests for migration rules.
15. Document unsupported features.
16. Preserve original source files.
17. Track all transformations.
18. Keep generated projects reproducible.
19. Ensure AI-disabled mode remains fully functional.
20. Never claim successful migration without validation.

---

# 22. Agent Execution Instructions

You are the primary software architect and implementation engineer for WorkerForge.

Your responsibility is to build the actual working application.

Do not merely produce architecture documents or mock interfaces.

### Before Coding

1. Inspect the existing repository.
2. Review existing project configuration.
3. Identify implemented functionality.
4. Identify missing infrastructure.
5. Read this implementation guide.
6. Create an implementation checklist.

Do not overwrite working code without inspection.

### During Development

- Implement one phase at a time.
- Install only necessary dependencies.
- Maintain module boundaries.
- Run tests after each major implementation.
- Fix errors before proceeding.
- Keep documentation synchronized.
- Maintain `.env.example`.
- Never invent completed features.
- Do not require AI configuration to start development.

### Progress Tracking

Maintain:

`docs/IMPLEMENTATION_STATUS.md`

Track:

- NOT_STARTED
- IN_PROGRESS
- BLOCKED
- COMPLETED

Include:

- Implemented modules.
- Pending modules.
- Tests executed.
- Known limitations.
- Current blockers.
- Next tasks.

### Completion Reporting

After each phase, report:

1. Implemented functionality.
2. Files created or modified.
3. Dependencies added.
4. Commands executed.
5. Tests passed or failed.
6. Known limitations.
7. Next phase.

If a requirement is technically impossible or unsafe, explain why and propose a concrete alternative.

Do not silently skip requirements.

---

# Final Product Objective

Build WorkerForge as a universal, extensible, AI-optional migration platform.

The platform must support both:

**Non-AI Workflow**

Import → Analyze → Plan → Deterministic Migration → Validate → Export.

**AI-Assisted Workflow**

Import → Analyze → Plan → Deterministic Migration → Optional AI Transformation → Validate → Export.

Both workflows must use the same core architecture.

AI must enhance migration capabilities without becoming a dependency for the platform's fundamental functionality.

The ultimate goal:

**Import an existing web project → Convert it into a working Cloudflare Workers project → Validate it → Export it.**
