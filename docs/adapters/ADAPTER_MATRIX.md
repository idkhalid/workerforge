# Framework Adapter Support Matrix

| Priority | Adapter ID | Framework | Deterministic Capabilities | Explicit Limitations / Manual or AI Boundaries |
|---|---|---|---|---|
| **P0** | `static` | Static HTML & CSS | `parse5` HTML asset rewriting, `PostCSS` `url()` normalization, `404.html` detection, binary asset preservation | Server-side `.htaccess` CGI directives |
| **P0** | `vanilla-js` | Vanilla JS / TS | Babel syntax & module check, ES module preservation under `public/` | Server-only Node APIs imported inside browser scripts |
| **P1** | `php-native` | PHP Native | Tree-sitter PHP AST compilation of `$_GET`, `$_POST`, `$_SERVER`, `header()`, `http_response_code()`, `json_encode()`, pure functions, loops, conditionals, and embedded HTML | `PDO`/`mysqli` (D1/Hyperdrive), `$_SESSION` (Cookies/KV/DO), `move_uploaded_file`/local FS (R2), OOP classes, `exec` |
| **P1** | `node` | Basic Node.js | Babel AST conversion of `http.createServer` handlers and `process.env.*` to Workers Fetch + `env` bindings | `child_process`, `net.createServer`, mutable `fs`, native C++ addons |
| **P2** | `express` | Express.js | Babel AST conversion of `app.get/post/put/delete/patch` routes, `:params`, `req.query`, JSON/form `req.body`, `res.status().json()/send()/redirect()` | Disk-backed `multer`, memory `express-session`, disk view engines |
| **P2** | `react` | React SPA | Static asset packaging, `single-page-application` fallback config, JSX/TSX preservation | Custom Node SSR streams |
| **P2** | `vue` | Vue SPA | Static asset packaging, `single-page-application` fallback config, `.vue` SFC preservation | Node-coupled Nuxt SSR without Nitro Cloudflare preset |
| **P3** | `laravel` | Laravel | `public/` static asset extraction, SQL schema analysis, architectural boundary report | Artisan container, Eloquent ORM, Blade server rendering |
