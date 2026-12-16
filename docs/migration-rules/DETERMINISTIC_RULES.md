# Deterministic Migration Rules

WorkerForge prioritizes deterministic, reproducible AST transformations over probabilistic text generation.

## 1. Static HTML (`parse5`)
- Parses HTML5 documents into a `parse5` AST with source locations.
- Normalizes relative asset references (`<link href>`, `<script src>`, `<img src>`, `<a href>`, `<form action>`).
- Maps documents into `public/` and enables Cloudflare Workers Static Assets (`assets.directory = "./public"`, `binding = "ASSETS"`).
- Enables `"not_found_handling": "404-page"` automatically when `404.html` is present, or `"single-page-application"` for React/Vue SPAs.

## 2. CSS Stylesheets (`PostCSS`)
- Parses stylesheets via PostCSS AST and normalizes relative `url(...)` declarations while leaving data URIs and external URLs untouched.
- Preserves malformed CSS files verbatim with `requiresManualReview: true` rather than failing silently.

## 3. Client-Side Vanilla JavaScript & ES Modules (`Babel`)
- Parses JS/TS modules with Babel to verify syntax and detect misplaced server-only Node modules.
- Preserves relative ES module imports under `public/` for zero-build static asset serving.

## 4. SQL DDL (`node-sql-parser` + Dialect Converter)
- Detects MySQL, PostgreSQL, and SQLite dialects.
- Generates D1-compatible SQLite migrations under `migrations/` (`AUTO_INCREMENT` -> `INTEGER PRIMARY KEY AUTOINCREMENT`, `VARCHAR(n)` -> `TEXT`, strips `ENGINE=InnoDB`) while flagging dialect nuances for review.

## 5. PHP Native (`Tree-sitter PHP`)
- Maps `$_GET` -> `url.searchParams.get(...)`
- Maps `$_POST` -> `formData` / JSON body fields
- Maps `$_SERVER['REQUEST_METHOD']` & HTTP headers -> `request.method` & `request.headers`
- Maps `header("Key: Value")` -> `responseHeaders.set("Key", "Value")`
- Maps `json_encode(...)` -> `JSON.stringify(...)`
- Converts pure functions, scalar/array expressions, `.` string concatenation, `isset()`, `empty()`, `if / elseif / else`, `foreach`, `for`, `while`, `echo`, and embedded HTML blocks into typed Cloudflare Workers `Response` handlers.
- Preserves files using `PDO`, `mysqli`, `$_SESSION`, `$_FILES`, `move_uploaded_file`, OOP classes, or local filesystem APIs in `original-source/` and generates explicit structured manual-review stubs in deterministic mode.
