# WorkerForge — PHP Runtime Migration Implementation Guide

> Scope: PHP `cURL`, Raw Request Streams (`php://input`), Database (`PDO` / `mysqli`), Sessions (`$_SESSION`), and Local Filesystem Writes  
> Target Runtime: Cloudflare Workers (V8 Isolates + Web Standard APIs + Workers Bindings)  
> Strategy: Deterministic AST First + Explicit Binding/Manual Boundaries + Optional AI Semantic Migration

---

## 1. Overview & Migration Classification

Cloudflare Workers executes JavaScript/TypeScript inside stateless V8 isolates using Web Standard APIs (`fetch`, `Request`, `Response`, `Headers`, `Web Crypto`) and explicit platform bindings (`D1`, `Hyperdrive`, `R2`, `KV`, `Durable Objects`).

Standard PHP server constructs fall into two implementation tiers inside WorkerForge:

| PHP Feature | Cloudflare Workers Target | Strategy in WorkerForge |
|---|---|---|
| `file_get_contents('php://input')` | `await request.text()` / `await request.json()` | **Deterministic AST** (safe 1-to-1 request stream mapping) |
| `curl_init` / `curl_setopt_array` / `curl_exec` / `curl_close` | `await fetch(url, init)` + `AbortSignal.timeout()` | **Deterministic AST (standard HTTP subset)** + Manual/AI fallback for exotic libcurl options |
| `PDO` / `mysqli` | Cloudflare **D1** (`env.DB`) or **Hyperdrive** (`env.HYPERDRIVE`) | **Context-Dependent** (SQL DDL auto-migrated + binding scaffolded; queries migrated via manual refactor or Optional AI) |
| `session_start()` / `$_SESSION` | Signed HTTP-only Cookies (Web Crypto), **Workers KV** (`env.SESSION_KV`), or **Durable Objects** | **Context-Dependent** (never auto-guessed due to auth/revocation semantics) |
| `file_put_contents()` / `move_uploaded_file()` / `fopen('w')` | **Cloudflare R2** (`env.STORAGE.put()`) + `await request.formData()` | **Context-Dependent** (binding scaffolded; bucket keys, ACLs, and content types reviewed manually or via Optional AI) |

---

## 2. Raw Request Body Streams (`file_get_contents('php://input')`)

### 2.1 Why It Fails on Workers
In PHP, `php://input` is a read-only I/O stream exposing the raw HTTP request body (commonly paired with `json_decode()` for AJAX/JSON `POST`, `PUT`, or `PATCH` endpoints). Cloudflare Workers has no PHP stream wrapper; the incoming body lives on the `Request` object and can only be consumed asynchronously once (or via `request.clone()`).

### 2.2 AST Detection Rules (`packages/parsers/src/php`)
1. Detect `function_call_expression` where `function === "file_get_contents"`.
2. Inspect argument 0:
   - If literal string equals `"php://input"` (case-insensitive), classify as `raw_request_body` (deterministic).
   - If path starts with `http://` or `https://`, classify as `http_read` (`fetch()`).
   - Otherwise classify as `readonly_asset` (`env.ASSETS.fetch()`).

### 2.3 Deterministic Runtime Mapping (`packages/adapters/src/php-native`)
In the generated `handle(request: Request, env: Env, ctx: ExecutionContext)` wrapper:
- Cache the raw request text once (`const rawBody = await readRawBodyOnce(request)`) so both `$_POST` parsing and `file_get_contents('php://input')` can read the payload without triggering `Body already used` errors.
- Map `phpFileGetContents("php://input", ...)` directly to `rawBody`.

#### Example Transformation

**Source PHP:**
```php
<?php
header('Content-Type: application/json; charset=utf-8');
$raw = file_get_contents('php://input');
$payload = json_decode($raw, true);

if (empty($payload['title'])) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'error' => 'Title is required']);
    exit;
}

echo json_encode(['ok' => true, 'received' => $payload['title']]);
```

**Target Cloudflare Workers TypeScript:**
```ts
export async function handle(
  request: Request,
  _env: Env,
  _ctx: ExecutionContext
): Promise<Response> {
  const rawBody =
    request.method === "GET" || request.method === "HEAD"
      ? ""
      : await request.text();

  const payload = JSON.parse(rawBody || "null") as { title?: string } | null;

  if (!payload?.title) {
    return Response.json(
      { ok: false, error: "Title is required" },
      { status: 400 }
    );
  }

  return Response.json({ ok: true, received: payload.title });
}
```

---

## 3. PHP `cURL` Extension → Web Standard `fetch()`

### 3.1 Supported Option Mapping Matrix
Cloudflare Workers provides the standard Fetch API natively at the edge. The standard HTTP subset of `libcurl` maps deterministically as follows:

| PHP cURL Construct / Option | Workers Fetch Equivalent | Notes |
|---|---|---|
| `curl_init($url?)` | Create mutable config object `{ url, method: "GET", headers: new Headers(), body: undefined, timeoutMs: undefined }` | Handle stored in local variable |
| `CURLOPT_URL` | `config.url` | Required before `curl_exec()` |
| `CURLOPT_POST => true` | `config.method = "POST"` | — |
| `CURLOPT_CUSTOMREQUEST` | `config.method = String(val).toUpperCase()` | Supports `PUT`, `PATCH`, `DELETE` |
| `CURLOPT_HTTPHEADER` | Parse `"Name: Value"` array into `Headers` | Preserves multi-header values |
| `CURLOPT_POSTFIELDS` | `string` / `URLSearchParams` / `FormData` | Pair with `http_build_query()` (`URLSearchParams.toString()`) and auto-set `application/x-www-form-urlencoded` if `Content-Type` unset |
| `CURLOPT_TIMEOUT` / `CURLOPT_TIMEOUT_MS` | `signal: AbortSignal.timeout(ms)` | Enforces bounded outbound latency |
| `CURLOPT_FOLLOWLOCATION` | `redirect: val ? "follow" : "manual"` | — |
| `CURLOPT_RETURNTRANSFER` | `await response.text()` | Workers `fetch()` always returns a `Response` object |
| `curl_exec($ch)` | `await fetch(config.url, init)` → `response.text()` or `false` on error | Catch network/timeout errors and return `false` to preserve PHP error checks |
| `curl_getinfo($ch, CURLINFO_HTTP_CODE)` | `lastResponse.status` | Stored on handle state |
| `curl_close($ch)` | No-op | V8 garbage collects the handle |

### 3.2 Unsafe / Unsupported cURL Options (Must Flag & Never Blindly Emulate)
- `CURLOPT_SSL_VERIFYPEER => false` / `CURLOPT_SSL_VERIFYHOST => false`: Cloudflare Workers always enforces valid TLS certificates on outbound HTTPS connections. Emit a compatibility warning explaining that disabling TLS verification is ignored/unsupported at the edge.
- Non-HTTP protocols (`ftp://`, `sftp://`, `smtp://`), client mTLS file paths (`CURLOPT_SSLCERT`), local cookie jars (`CURLOPT_COOKIEJAR`), or proxy tunneling (`CURLOPT_PROXY`): Flag as `unsupported` / `manual_review` (recommend Cloudflare mTLS bindings or `cloudflare:sockets`).

### 3.3 Target Runtime Helper Pattern
```ts
interface PhpCurlHandle {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
  timeoutMs?: number;
  redirect: RequestRedirect;
  lastStatus: number;
  lastError: string;
}

async function phpCurlExec(ch: PhpCurlHandle): Promise<string | false> {
  try {
    const res = await fetch(ch.url, {
      method: ch.method,
      headers: ch.headers,
      body: ch.method === "GET" || ch.method === "HEAD" ? undefined : ch.body,
      redirect: ch.redirect,
      signal: ch.timeoutMs ? AbortSignal.timeout(ch.timeoutMs) : undefined
    });
    ch.lastStatus = res.status;
    return await res.text();
  } catch (err) {
    ch.lastError = err instanceof Error ? err.message : String(err);
    return false;
  }
}
```

---

## 4. Database Access (`PDO` / `mysqli`) → Cloudflare D1 & Hyperdrive

### 4.1 Why Direct 1-to-1 AST Replacement Is Unsafe
Database queries depend on dialect semantics (MySQL `AUTO_INCREMENT`, `LIMIT/OFFSET`, transactions, named vs positional placeholders, connection pooling, and existing external data residency). WorkerForge therefore splits database migration into:

1. **Deterministic Phase**:
   - Detects `new PDO(...)`, `new mysqli(...)`, `mysqli_*`, `pg_*`, and `.sql` schema files via Tree-sitter PHP + `node-sql-parser`.
   - Generates D1 SQLite migrations under `migrations/0001_*.sql`.
   - Emits `d1_databases` or `hyperdrive` binding entries in `wrangler.jsonc` with `<REPLACE_WITH_...>` placeholders (never inventing production IDs).
   - Emits typed `Env` interfaces in `src/lib/env.ts` and step-by-step `wrangler d1 create` / `wrangler hyperdrive create` commands in `README.md`.
   - Preserves original PHP source under `original-source/` and generates a safe `501` stub in Deterministic Mode.
2. **Manual or Optional AI-Assisted Phase**:
   - Rewrites prepared statements to parameterized D1 or Hyperdrive calls (strictly preserving SQL injection protection via `.bind(...)`).

### 4.2 Target Patterns

#### Option A — Cloudflare D1 (SQLite at the Edge)
```ts
const { results } = await env.DB
  .prepare("SELECT id, sku, title, price_cents FROM products WHERE category = ?1")
  .bind(category)
  .all();

return Response.json({ items: results });
```

#### Option B — Cloudflare Hyperdrive (Existing MySQL / PostgreSQL)
Enable `"compatibility_flags": ["nodejs_compat"]` and bind `HYPERDRIVE` in `wrangler.jsonc`, then connect using `env.HYPERDRIVE.connectionString` with `pg` or `mysql2` inside the request handler.

---

## 5. Session State (`session_start()` / `$_SESSION`)

### 5.1 Architectural Constraint
PHP stores session files on local server disk (`/tmp/sess_*`). Cloudflare Workers isolates are stateless and distributed globally across PoPs, so server memory or local files cannot hold session state across requests.

### 5.2 Supported Replacement Strategies

| Strategy | Best For | Cloudflare Primitive |
|---|---|---|
| **Signed HTTP-only Cookie** | Lightweight auth claims (`userId`, `role`) | Web Crypto HMAC-SHA256 (`crypto.subtle`) + `Set-Cookie: ...; HttpOnly; Secure; SameSite=Lax` |
| **Workers KV Session Store** | Server-revocable sessions with TTL | `env.SESSION_KV.put(sessionId, json, { expirationTtl: 86400 })` + opaque session ID cookie |
| **Durable Objects** | Strongly consistent, real-time or high-write session state | `env.SESSIONS.get(id)` |

### 5.3 Example KV Session Helper Pattern
```ts
export async function getSession(
  request: Request,
  env: Env
): Promise<Record<string, unknown> | null> {
  const cookie = request.headers.get("Cookie") ?? "";
  const match = /(?:^|;\s*)wf_sid=([A-Za-z0-9_-]+)/.exec(cookie);
  if (!match) return null;
  const raw = await env.SESSION_KV.get(`session:${match[1]}`);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}
```

---

## 6. Local Filesystem Writes & File Uploads → Cloudflare R2

### 6.1 Mapping Rules
- **Read-only project assets** (`file_get_contents(__DIR__ . '/config.js')`): Automatically migrated deterministically to `env.ASSETS.fetch(...)` with source assets placed in `public/`.
- **Multipart uploads (`$_FILES` + `move_uploaded_file()`) & mutable disk writes (`file_put_contents`, `fopen('w')`, `unlink`)**:
  - Analyzer detects and adds an `r2_buckets` binding (`binding: "STORAGE"`) to `wrangler.jsonc` plus `npx wrangler r2 bucket create` to `README.md`.
  - Handler must validate file size/MIME type, generate a safe object key (blocking path traversal), and stream bytes directly to R2.

### 6.2 Example R2 Upload Pattern
```ts
export async function handleUpload(
  request: Request,
  env: Env
): Promise<Response> {
  const formData = await request.formData();
  const file = formData.get("avatar");

  if (!(file instanceof File)) {
    return Response.json({ error: "Missing file field" }, { status: 400 });
  }

  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const objectKey = `uploads/${crypto.randomUUID()}-${safeName}`;

  await env.STORAGE.put(objectKey, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type || "application/octet-stream" }
  });

  return Response.json({ uploaded: true, key: objectKey }, { status: 201 });
}
```

---

## 7. Security & Verification Requirements

1. **Secrets Hygiene**: Never hardcode API tokens, bot tokens, or database passwords in generated TypeScript or `wrangler.jsonc`. Store them in `.dev.vars` locally and upload via `npx wrangler secret put <NAME>`.
2. **AST Patch Validation**: Every deterministic or AI-generated TypeScript file must pass Babel TypeScript AST verification and forbid unsupported Node modules (`fs`, `child_process`, `net`, `tls`, `eval`).
3. **Wrangler Sandbox Gate**: Every migrated Workers bundle must pass `wrangler deploy --dry-run` and isolated runtime `fetch()` verification before ZIP export.
4. **Vitest Coverage**:
   - Deterministic tests for `php://input` JSON POST, standard `cURL` → `fetch()` with mocked HTTP responses, and timeout handling.
   - Integration tests verifying `PDO` → D1, `$_SESSION` → KV/Cookie, and `move_uploaded_file` → R2 bindings, `wrangler.jsonc`, and `README.md` runbook generation.
