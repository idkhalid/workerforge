import Parser from "web-tree-sitter";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export type PhpSyntaxNode = Parser.SyntaxNode;
export type PhpSyntaxTree = Parser.Tree;

let phpParserPromise: Promise<Parser> | null = null;

async function getPhpParser(): Promise<Parser> {
  if (!phpParserPromise) {
    phpParserPromise = (async () => {
      await Parser.init();
      const wasmPath = require.resolve("tree-sitter-wasms/out/tree-sitter-php.wasm");
      const PhpLang = await Parser.Language.load(wasmPath);
      const parser = new Parser();
      parser.setLanguage(PhpLang);
      return parser;
    })();
  }
  return phpParserPromise;
}

export async function parsePhpSyntaxTree(sourceCode: string): Promise<PhpSyntaxTree> {
  const parser = await getPhpParser();
  return parser.parse(sourceCode);
}

export interface PhpSuperglobalAccess {
  superglobal:
    | "$_GET"
    | "$_POST"
    | "$_SERVER"
    | "$_SESSION"
    | "$_COOKIE"
    | "$_FILES"
    | "$_REQUEST"
    | "$_ENV";
  key?: string;
  line: number;
  column: number;
}

export interface PhpConstructUsage {
  kind:
    | "pdo"
    | "mysqli"
    | "pg"
    | "sqlite"
    | "session"
    | "file_upload"
    | "readonly_file"
    | "raw_request_body"
    | "http_outbound"
    | "r2_write"
    | "filesystem"
    | "header"
    | "json_encode"
    | "json_decode"
    | "extension_or_exec";
  identifier: string;
  detail?: string;
  line: number;
  column: number;
}

export interface PhpAstAnalysis {
  filePath: string;
  syntaxValid: boolean;
  hasSyntaxErrorNodes: boolean;
  namespaces: string[];
  imports: string[];
  functions: string[];
  classes: string[];
  superglobals: PhpSuperglobalAccess[];
  constructs: PhpConstructUsage[];
  hasEmbeddedHtml: boolean;
  isBladeTemplate: boolean;
  /** True when the deterministic AST compiler can emit working Cloudflare Workers code */
  deterministicConvertible: boolean;
  /** True when file uses stateful bindings (PDO/session/upload) where Optional AI can further refine idiomatic code */
  aiRefinementRecommended: boolean;
  nonDeterministicReasons: string[];
}

const SUPERGLOBALS = new Set([
  "$_GET",
  "$_POST",
  "$_SERVER",
  "$_SESSION",
  "$_COOKIE",
  "$_FILES",
  "$_REQUEST",
  "$_ENV"
]);

const READONLY_FILE_FUNCTIONS = new Set([
  "file_get_contents",
  "file_exists",
  "is_file"
]);

const R2_WRITE_FUNCTIONS = new Set([
  "file_put_contents"
]);

const FILESYSTEM_FUNCTIONS = new Set([
  "fopen",
  "fwrite",
  "fread",
  "unlink",
  "mkdir",
  "rmdir",
  "scandir",
  "glob",
  "copy",
  "rename"
]);

const SESSION_FUNCTIONS = new Set([
  "session_start",
  "session_destroy",
  "session_regenerate_id",
  "session_unset",
  "session_write_close"
]);

const CURL_FUNCTIONS = new Set([
  "curl_init",
  "curl_setopt",
  "curl_setopt_array",
  "curl_exec",
  "curl_getinfo",
  "curl_error",
  "curl_close"
]);

const UNSUPPORTED_CURL_OPT_REGEX = /\b(CURLOPT_PROXY|CURLOPT_COOKIEJAR|CURLOPT_COOKIEFILE|CURLOPT_SSLCERT|CURLOPT_SSLKEY|CURLOPT_INTERFACE)\b/;

const EXEC_AND_EXT_FUNCTIONS = new Set([
  "exec",
  "shell_exec",
  "system",
  "passthru",
  "proc_open",
  "popen",
  "mail",
  "imagecreatetruecolor",
  "imagick"
]);

export async function analyzePhpSource(
  sourceCode: string,
  filePath: string
): Promise<PhpAstAnalysis> {
  const tree = await parsePhpSyntaxTree(sourceCode);
  const root = tree.rootNode;

  const analysis: PhpAstAnalysis = {
    filePath,
    syntaxValid: !root.hasError,
    hasSyntaxErrorNodes: root.hasError,
    namespaces: [],
    imports: [],
    functions: [],
    classes: [],
    superglobals: [],
    constructs: [],
    hasEmbeddedHtml: false,
    isBladeTemplate: filePath.toLowerCase().endsWith(".blade.php"),
    deterministicConvertible: true,
    aiRefinementRecommended: false,
    nonDeterministicReasons: []
  };

  function walk(node: PhpSyntaxNode): void {
    const line = node.startPosition.row + 1;
    const column = node.startPosition.column;

    switch (node.type) {
      case "text": {
        if (node.text.trim().length > 0) {
          analysis.hasEmbeddedHtml = true;
        }
        break;
      }

      case "namespace_definition": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          analysis.namespaces.push(nameNode.text);
        }
        break;
      }

      case "namespace_use_declaration": {
        analysis.imports.push(node.text.replace(/^use\s+|;$/g, "").trim());
        break;
      }

      case "include_expression":
      case "include_once_expression":
      case "require_expression":
      case "require_once_expression": {
        analysis.imports.push(node.text.trim());
        analysis.nonDeterministicReasons.push(
          `Dynamic PHP file inclusion (${node.type}) at line ${line}`
        );
        break;
      }

      case "function_definition": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          analysis.functions.push(nameNode.text);
        }
        break;
      }

      case "class_declaration": {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          analysis.classes.push(nameNode.text);
        }
        analysis.nonDeterministicReasons.push(
          `PHP OOP class '${nameNode?.text ?? "anonymous"}' requires semantic migration`
        );
        break;
      }

      case "object_creation_expression": {
        const text = node.text;
        if (/^new\s+\\?PDO\b/i.test(text)) {
          const engine = text.includes("pgsql:")
            ? "postgresql"
            : text.includes("sqlite:")
              ? "sqlite"
              : "mysql";
          analysis.constructs.push({
            kind: "pdo",
            identifier: "new PDO",
            detail: engine,
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
          if (engine === "postgresql") {
            analysis.nonDeterministicReasons.push(
              `PDO PostgreSQL connection at line ${line} requires Cloudflare Hyperdrive pg client adaptation`
            );
          }
        } else if (/^new\s+\\?mysqli\b/i.test(text)) {
          analysis.constructs.push({
            kind: "mysqli",
            identifier: "new mysqli",
            detail: "mysql",
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
          analysis.nonDeterministicReasons.push(
            `mysqli connection at line ${line} requires Cloudflare D1 or Hyperdrive migration`
          );
        } else if (/^new\s+\\?SQLite3\b/i.test(text)) {
          analysis.constructs.push({
            kind: "sqlite",
            identifier: "new SQLite3",
            detail: "sqlite",
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
          analysis.nonDeterministicReasons.push(
            `SQLite3 instance at line ${line} requires Cloudflare D1 migration`
          );
        }
        break;
      }

      case "variable_name": {
        const varText = node.text;
        if (SUPERGLOBALS.has(varText)) {
          let key: string | undefined;
          if (node.parent?.type === "subscript_expression") {
            const indexNode = node.parent.namedChildren[1];
            if (
              indexNode &&
              (indexNode.type === "string" || indexNode.type === "encapsed_string")
            ) {
              key = indexNode.text.replace(/^['"]|['"]$/g, "");
            }
          }
          const sg = varText as PhpSuperglobalAccess["superglobal"];
          analysis.superglobals.push({
            superglobal: sg,
            key,
            line,
            column
          });

          if (sg === "$_SESSION") {
            analysis.constructs.push({
              kind: "session",
              identifier: "$_SESSION",
              detail: key,
              line,
              column
            });
            analysis.aiRefinementRecommended = true;
          } else if (sg === "$_FILES") {
            analysis.constructs.push({
              kind: "file_upload",
              identifier: "$_FILES",
              detail: key,
              line,
              column
            });
            analysis.aiRefinementRecommended = true;
          }
        }
        break;
      }

      case "function_call_expression": {
        const fnNode = node.childForFieldName("function");
        const fnName = fnNode?.text.toLowerCase() ?? "";

        if (fnName === "header" || fnName === "http_response_code") {
          analysis.constructs.push({
            kind: "header",
            identifier: fnName,
            line,
            column
          });
        } else if (fnName === "json_encode") {
          analysis.constructs.push({
            kind: "json_encode",
            identifier: "json_encode",
            line,
            column
          });
        } else if (fnName === "json_decode") {
          analysis.constructs.push({
            kind: "json_decode",
            identifier: "json_decode",
            line,
            column
          });
        } else if (fnName === "move_uploaded_file") {
          analysis.constructs.push({
            kind: "file_upload",
            identifier: "move_uploaded_file",
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
        } else if (
          fnName === "file_get_contents" &&
          /file_get_contents\s*\(\s*['"]php:\/\/input['"]\s*\)/i.test(node.text)
        ) {
          analysis.constructs.push({
            kind: "raw_request_body",
            identifier: fnName,
            line,
            column
          });
        } else if (READONLY_FILE_FUNCTIONS.has(fnName)) {
          analysis.constructs.push({
            kind: "readonly_file",
            identifier: fnName,
            line,
            column
          });
        } else if (R2_WRITE_FUNCTIONS.has(fnName)) {
          analysis.constructs.push({
            kind: "r2_write",
            identifier: fnName,
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
        } else if (FILESYSTEM_FUNCTIONS.has(fnName)) {
          analysis.constructs.push({
            kind: "filesystem",
            identifier: fnName,
            line,
            column
          });
          analysis.nonDeterministicReasons.push(
            `Local filesystem call ${fnName}() at line ${line} is unsupported in Workers; migrate to R2 or Static Assets`
          );
        } else if (SESSION_FUNCTIONS.has(fnName)) {
          analysis.constructs.push({
            kind: "session",
            identifier: fnName,
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
        } else if (fnName.startsWith("mysqli_")) {
          analysis.constructs.push({
            kind: "mysqli",
            identifier: fnName,
            detail: "mysql",
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
          analysis.nonDeterministicReasons.push(
            `${fnName}() at line ${line} requires D1 or Hyperdrive database migration`
          );
        } else if (fnName.startsWith("pg_")) {
          analysis.constructs.push({
            kind: "pg",
            identifier: fnName,
            detail: "postgresql",
            line,
            column
          });
          analysis.aiRefinementRecommended = true;
          analysis.nonDeterministicReasons.push(
            `${fnName}() at line ${line} requires Cloudflare Hyperdrive migration`
          );
        } else if (CURL_FUNCTIONS.has(fnName)) {
          const unsupportedOpt = UNSUPPORTED_CURL_OPT_REGEX.exec(node.text);
          if (unsupportedOpt) {
            analysis.constructs.push({
              kind: "extension_or_exec",
              identifier: unsupportedOpt[1]!,
              line,
              column
            });
            analysis.nonDeterministicReasons.push(
              `Unsupported cURL option ${unsupportedOpt[1]} at line ${line} cannot run directly in Cloudflare Workers`
            );
          } else {
            analysis.constructs.push({
              kind: "http_outbound",
              identifier: fnName,
              line,
              column
            });
          }
        } else if (EXEC_AND_EXT_FUNCTIONS.has(fnName)) {
          analysis.constructs.push({
            kind: "extension_or_exec",
            identifier: fnName,
            line,
            column
          });
          analysis.nonDeterministicReasons.push(
            `PHP function ${fnName}() at line ${line} cannot run directly in Cloudflare Workers`
          );
        }
        break;
      }

      default:
        break;
    }

    for (const child of node.namedChildren) {
      walk(child);
    }
  }

  walk(root);

  if (analysis.isBladeTemplate) {
    analysis.nonDeterministicReasons.push(
      "Laravel Blade template requires component migration"
    );
  }
  if (analysis.hasSyntaxErrorNodes) {
    analysis.nonDeterministicReasons.push("PHP file contains syntax parse errors");
  }

  analysis.deterministicConvertible = analysis.nonDeterministicReasons.length === 0;
  return analysis;
}
