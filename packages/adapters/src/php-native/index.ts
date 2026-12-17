import path from "node:path";
import {
  analyzePhpSource,
  parsePhpSyntaxTree,
  type PhpSyntaxNode
} from "@workerforge/parsers";
import type {
  AnalysisResult,
  DetectionResult,
  FileTransformationPatch,
  FrameworkAdapter,
  MigrationPlan,
  ProjectContext,
  TransformationLogEntry,
  TransformationResult,
  ValidationResult
} from "@workerforge/shared";
import type {
  RegisteredRouteHandler,
  UrlRewriteRule
} from "@workerforge/target-workers";
import {
  shouldCopyAsPublicAsset,
  transformStaticAssetFile,
  validateGeneratedStaticBundle
} from "../shared-static.js";

function cleanPhpVarName(raw: string): string {
  const stripped = raw.replace(/^\$+/, "");
  const safe = stripped.replace(/[^A-Za-z0-9_]/g, "_");
  if (/^[0-9]/.test(safe)) return `_${safe}`;
  const reserved = new Set([
    "default",
    "class",
    "function",
    "return",
    "const",
    "let",
    "var",
    "export",
    "import",
    "switch",
    "case",
    "delete",
    "new"
  ]);
  return reserved.has(safe) ? `php_${safe}` : safe;
}

class UnsupportedPhpAstConstructError extends Error {
  constructor(nodeType: string, line: number, snippet: string) {
    super(
      `Unsupported PHP AST construct '${nodeType}' at line ${line}: ${snippet.slice(0, 60)}`
    );
    this.name = "UnsupportedPhpAstConstructError";
  }
}

interface PhpCompileScope {
  declaredVars: Set<string>;
  hoistedVars: Set<string>;
}

const PHP_BUILTIN_CONSTANTS: Record<string, string> = {
  true: "true",
  false: "false",
  null: "null",
  ENT_NOQUOTES: "0",
  ENT_COMPAT: "2",
  ENT_QUOTES: "3",
  ENT_IGNORE: "4",
  ENT_SUBSTITUTE: "8",
  ENT_HTML401: "0",
  ENT_XML1: "16",
  ENT_XHTML: "32",
  ENT_HTML5: "48",
  FILTER_VALIDATE_INT: "257",
  FILTER_VALIDATE_BOOLEAN: "258",
  FILTER_VALIDATE_FLOAT: "259",
  FILTER_VALIDATE_URL: "273",
  FILTER_VALIDATE_EMAIL: "274",
  FILTER_VALIDATE_IP: "275",
  JSON_HEX_TAG: "1",
  JSON_HEX_AMP: "2",
  JSON_HEX_APOS: "4",
  JSON_HEX_QUOT: "8",
  JSON_FORCE_OBJECT: "16",
  JSON_NUMERIC_CHECK: "32",
  JSON_UNESCAPED_SLASHES: "64",
  JSON_PRETTY_PRINT: "128",
  JSON_UNESCAPED_UNICODE: "256",
  CURLOPT_URL: '"CURLOPT_URL"',
  CURLOPT_POST: '"CURLOPT_POST"',
  CURLOPT_CUSTOMREQUEST: '"CURLOPT_CUSTOMREQUEST"',
  CURLOPT_HTTPHEADER: '"CURLOPT_HTTPHEADER"',
  CURLOPT_POSTFIELDS: '"CURLOPT_POSTFIELDS"',
  CURLOPT_TIMEOUT: '"CURLOPT_TIMEOUT"',
  CURLOPT_TIMEOUT_MS: '"CURLOPT_TIMEOUT_MS"',
  CURLOPT_CONNECTTIMEOUT: '"CURLOPT_CONNECTTIMEOUT"',
  CURLOPT_FOLLOWLOCATION: '"CURLOPT_FOLLOWLOCATION"',
  CURLOPT_MAXREDIRS: '"CURLOPT_MAXREDIRS"',
  CURLOPT_RETURNTRANSFER: '"CURLOPT_RETURNTRANSFER"',
  CURLOPT_USERAGENT: '"CURLOPT_USERAGENT"',
  CURLOPT_HEADER: '"CURLOPT_HEADER"',
  CURLOPT_SSL_VERIFYPEER: '"CURLOPT_SSL_VERIFYPEER"',
  CURLOPT_SSL_VERIFYHOST: '"CURLOPT_SSL_VERIFYHOST"',
  CURLINFO_HTTP_CODE: '"CURLINFO_HTTP_CODE"',
  CURLINFO_RESPONSE_CODE: '"CURLINFO_RESPONSE_CODE"',
  PHP_URL_SCHEME: "0",
  PHP_URL_HOST: "1",
  PHP_URL_PORT: "2",
  PHP_URL_USER: "3",
  PHP_URL_PASS: "4",
  PHP_URL_PATH: "5",
  PHP_URL_QUERY: "6",
  PHP_URL_FRAGMENT: "7",
  PHP_EOL: JSON.stringify("\n")
};

function decodePhpDoubleQuotedEscape(seq: string): string {
  switch (seq) {
    case "\\n":
      return "\n";
    case "\\r":
      return "\r";
    case "\\t":
      return "\t";
    case "\\v":
      return "\v";
    case "\\f":
      return "\f";
    case '\\"':
      return '"';
    case "\\$":
      return "$";
    case "\\\\":
      return "\\";
    default:
      return seq;
  }
}

function escapeForJsTemplateLiteral(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\$\{/g, "\\${");
}

function computePhpDirConstant(sourcePath: string): string {
  const normalized = sourcePath.replace(/^public\//, "");
  const dir = path.posix.dirname(normalized);
  if (dir === "." || dir === "") return "";
  return `/${dir.replace(/^\/+|\/+$/g, "")}`;
}

/**
 * Parses Apache .htaccess RewriteRule directives into Workers router UrlRewriteRule entries.
 */
export function parseHtaccessRewrites(htaccessContent: string): UrlRewriteRule[] {
  const rules: UrlRewriteRule[] = [];
  for (const rawLine of htaccessContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^RewriteRule\s+(\S+)\s+(\S+)(?:\s+\[([^\]]+)\])?/i.exec(line);
    if (!match) continue;

    const patternSource = match[1]!;
    const targetRaw = match[2]!;
    const flagsRaw = match[3] ?? "";

    if (targetRaw === "-") continue;

    try {
      new RegExp(patternSource);
    } catch {
      continue;
    }

    const flags = flagsRaw
      .split(",")
      .map((f) => f.trim().toUpperCase())
      .filter(Boolean);

    const caseInsensitive = flags.includes("NC");
    const appendQueryString = flags.includes("QSA");
    let redirectStatus: number | undefined;
    for (const f of flags) {
      if (f === "R") redirectStatus = 302;
      else if (f.startsWith("R=")) {
        const code = Number(f.slice(2));
        if (code >= 300 && code < 400) redirectStatus = code;
      }
    }

    const qIdx = targetRaw.indexOf("?");
    const rawTargetPath = qIdx >= 0 ? targetRaw.slice(0, qIdx) : targetRaw;
    const targetQuery = qIdx >= 0 ? targetRaw.slice(qIdx + 1) : "";
    const targetPath =
      rawTargetPath.startsWith("/") || /^https?:\/\//i.test(rawTargetPath)
        ? rawTargetPath
        : `/${rawTargetPath}`;

    rules.push({
      patternSource,
      caseInsensitive,
      targetPath,
      targetQuery,
      appendQueryString,
      redirectStatus
    });
  }
  return rules;
}

/**
 * Compiles a verified deterministic PHP file into a TypeScript Cloudflare Workers handler
 * by walking its Tree-sitter PHP AST. Supports:
 * - Superglobals: $_GET, $_POST, $_SERVER, $_COOKIE, $_SESSION (Workers KV), $_FILES (R2)
 * - Streams & HTTP: php://input, read-only file_get_contents -> ASSETS/fetch, file_put_contents/move_uploaded_file -> R2, standard cURL -> fetch()
 * - Database: PDO prepared statements -> Cloudflare D1 (env.DB)
 * - Control flow, async helper functions, unset(), short echo <?= ?>, and embedded HTML.
 */
export async function compilePhpAstToWorkersTs(params: {
  sourceCode: string;
  sourcePath: string;
  envImportPath: string;
}): Promise<string> {
  const tree = await parsePhpSyntaxTree(params.sourceCode);
  const root = tree.rootNode;
  if (root.hasError) {
    throw new UnsupportedPhpAstConstructError(
      "syntax_error",
      1,
      "Tree-sitter reported parse error"
    );
  }

  const phpDirConst = computePhpDirConstant(params.sourcePath);
  const phpFileConst = `/${params.sourcePath.replace(/^public\//, "")}`;

  const definedFunctionNames = new Set(
    root.namedChildren
      .filter((c) => c.type === "function_definition")
      .map((c) => c.childForFieldName("name")?.text)
      .filter((n): n is string => Boolean(n))
  );

  const helperFunctions: string[] = [];
  const mainLines: string[] = [];
  const mainScope: PhpCompileScope = {
    declaredVars: new Set(),
    hoistedVars: new Set()
  };

  let inShortEcho = false;

  function compileStringNode(node: PhpSyntaxNode, scope: PhpCompileScope): string {
    if (node.type === "string") {
      const inner = node.text
        .slice(1, -1)
        .replace(/\\'/g, "'")
        .replace(/\\\\/g, "\\");
      return JSON.stringify(inner);
    }

    if (node.type === "encapsed_string") {
      const hasInterpolation = node.namedChildren.some(
        (c) => c.type !== "string_content" && c.type !== "escape_sequence"
      );

      if (!hasInterpolation) {
        let decoded = "";
        for (const child of node.namedChildren) {
          if (child.type === "escape_sequence") {
            decoded += decodePhpDoubleQuotedEscape(child.text);
          } else {
            decoded += child.text;
          }
        }
        return JSON.stringify(decoded);
      }

      const parts: string[] = [];
      for (const child of node.namedChildren) {
        if (child.type === "escape_sequence") {
          parts.push(
            escapeForJsTemplateLiteral(decodePhpDoubleQuotedEscape(child.text))
          );
        } else if (child.type === "string_content") {
          parts.push(escapeForJsTemplateLiteral(child.text));
        } else {
          parts.push(`\${String(${compileExpr(child, scope)} ?? "")}`);
        }
      }
      return `\`${parts.join("")}\``;
    }

    return JSON.stringify(node.text);
  }

  /**
   * Compiles an lvalue (assignment target or unset target) without optional chaining.
   */
  function compileLvalue(node: PhpSyntaxNode, scope: PhpCompileScope): string {
    if (node.type === "variable_name") {
      if (node.text === "$_SESSION") return "sessionState.data";
      return cleanPhpVarName(node.text);
    }
    if (node.type === "subscript_expression") {
      const target = node.namedChildren[0];
      const index = node.namedChildren[1];
      if (!target || !index) {
        throw new UnsupportedPhpAstConstructError(
          "subscript_lvalue",
          node.startPosition.row + 1,
          node.text
        );
      }
      const idxExpr = compileExpr(index, scope);
      if (target.type === "variable_name" && target.text === "$_SESSION") {
        return `sessionState.data[String(${idxExpr})]`;
      }
      return `${compileLvalue(target, scope)}[${idxExpr}]`;
    }
    return compileExpr(node, scope);
  }

  function compileExpr(node: PhpSyntaxNode, scope: PhpCompileScope): string {
    const line = node.startPosition.row + 1;

    switch (node.type) {
      case "parenthesized_expression": {
        const inner = node.namedChildren[0];
        if (!inner) return "undefined";
        return `(${compileExpr(inner, scope)})`;
      }

      case "integer":
      case "float":
        return node.text;

      case "boolean":
        return node.text.toLowerCase();

      case "null":
        return "null";

      case "string":
      case "encapsed_string":
        return compileStringNode(node, scope);

      case "name": {
        if (node.text === "__DIR__") return JSON.stringify(phpDirConst);
        if (node.text === "__FILE__") return JSON.stringify(phpFileConst);
        const exactConst = PHP_BUILTIN_CONSTANTS[node.text];
        if (exactConst !== undefined) return exactConst;
        const lowerConst = PHP_BUILTIN_CONSTANTS[node.text.toLowerCase()];
        if (lowerConst !== undefined) return lowerConst;
        return node.text;
      }

      case "class_constant_access_expression": {
        const clsName = node.namedChildren[0]?.text ?? "";
        const constName = node.namedChildren[1]?.text ?? "";
        if (clsName.toUpperCase() === "PDO") {
          return JSON.stringify(`PDO::${constName}`);
        }
        return JSON.stringify(`${clsName}::${constName}`);
      }

      case "object_creation_expression": {
        const clsNode = node.namedChildren[0];
        const clsName = clsNode?.text.replace(/^\\+/, "") ?? "";
        if (clsName.toUpperCase() === "PDO") {
          return `phpCreatePdoD1Bridge(env)`;
        }
        throw new UnsupportedPhpAstConstructError(
          `object_creation:${clsName}`,
          line,
          node.text
        );
      }

      case "member_call_expression": {
        const objNode = node.childForFieldName("object") ?? node.namedChildren[0];
        const methodNode = node.childForFieldName("name") ?? node.namedChildren[1];
        const argsNode = node.childForFieldName("arguments") ?? node.namedChildren[2];
        if (!objNode || !methodNode) {
          throw new UnsupportedPhpAstConstructError(
            "member_call_expression",
            line,
            node.text
          );
        }
        const objExpr = compileExpr(objNode, scope);
        const methodName = methodNode.text;
        const compiledArgs = (argsNode?.namedChildren ?? []).map((a) =>
          compileExpr(a, scope)
        );
        return `(await (${objExpr})[${JSON.stringify(methodName)}](${compiledArgs.join(", ")}))`;
      }

      case "variable_name": {
        if (node.text === "$_GET") return "Object.fromEntries(queryParams.entries())";
        if (node.text === "$_POST") return "postParams";
        if (node.text === "$_SERVER") return "serverMeta";
        if (node.text === "$_SESSION") return "sessionState.data";
        if (node.text === "$_FILES") return "uploadedFiles";
        if (node.text === "$_COOKIE") return "cookieMap";
        if (node.text === "$_REQUEST") return "{ ...Object.fromEntries(queryParams.entries()), ...postParams }";
        if (node.text.startsWith("$_")) {
          throw new UnsupportedPhpAstConstructError("superglobal", line, node.text);
        }
        return cleanPhpVarName(node.text);
      }

      case "subscript_expression": {
        const target = node.namedChildren[0];
        const index = node.namedChildren[1];
        if (!target || !index) {
          throw new UnsupportedPhpAstConstructError(
            "subscript_expression",
            line,
            node.text
          );
        }
        const compiledIdx = compileExpr(index, scope);
        if (target.type === "variable_name") {
          if (target.text === "$_GET") {
            return `(queryParams.get(String(${compiledIdx})) ?? undefined)`;
          }
          if (target.text === "$_POST") {
            return `(postParams[String(${compiledIdx})] ?? undefined)`;
          }
          if (target.text === "$_SERVER") {
            return `(serverMeta[String(${compiledIdx})] ?? "")`;
          }
          if (target.text === "$_SESSION") {
            return `(sessionState.data[String(${compiledIdx})] ?? undefined)`;
          }
          if (target.text === "$_FILES") {
            return `(uploadedFiles[String(${compiledIdx})] ?? undefined)`;
          }
          if (target.text === "$_COOKIE") {
            return `(cookieMap[String(${compiledIdx})] ?? undefined)`;
          }
          if (target.text.startsWith("$_")) {
            throw new UnsupportedPhpAstConstructError(
              "superglobal_subscript",
              line,
              node.text
            );
          }
        }
        return `(${compileExpr(target, scope)})?.[${compiledIdx}]`;
      }

      case "binary_expression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1];
        if (!leftNode || !rightNode) {
          throw new UnsupportedPhpAstConstructError(
            "binary_expression",
            line,
            node.text
          );
        }
        const opRaw = params.sourceCode
          .slice(leftNode.endIndex, rightNode.startIndex)
          .trim();
        const left = compileExpr(leftNode, scope);
        const right = compileExpr(rightNode, scope);

        if (opRaw === ".") {
          return `(String(${left} ?? "") + String(${right} ?? ""))`;
        }
        if (opRaw === "and") return `(${left} && ${right})`;
        if (opRaw === "or") return `(${left} || ${right})`;
        return `(${left} ${opRaw} ${right})`;
      }

      case "unary_op_expression": {
        const operand = node.namedChildren[0];
        if (!operand) {
          throw new UnsupportedPhpAstConstructError(
            "unary_op_expression",
            line,
            node.text
          );
        }
        const op = params.sourceCode.slice(node.startIndex, operand.startIndex).trim();
        return `(${op}${compileExpr(operand, scope)})`;
      }

      case "conditional_expression": {
        const condNode = node.childForFieldName("condition") ?? node.namedChildren[0];
        const bodyNode = node.childForFieldName("body") ?? node.namedChildren[1];
        const altNode = node.childForFieldName("alternative") ?? node.namedChildren[2];
        if (!condNode || !altNode) {
          throw new UnsupportedPhpAstConstructError(
            "conditional_expression",
            line,
            node.text
          );
        }
        const cond = compileExpr(condNode, scope);
        if (!bodyNode) {
          return `(${cond} ? ${cond} : ${compileExpr(altNode, scope)})`;
        }
        return `(${cond} ? ${compileExpr(bodyNode, scope)} : ${compileExpr(altNode, scope)})`;
      }

      case "assignment_expression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1];
        if (!leftNode || !rightNode) {
          throw new UnsupportedPhpAstConstructError(
            "assignment_expression",
            line,
            node.text
          );
        }
        const rhs = compileExpr(rightNode, scope);
        if (leftNode.type === "variable_name" && !leftNode.text.startsWith("$_")) {
          const varName = cleanPhpVarName(leftNode.text);
          if (!scope.declaredVars.has(varName)) {
            scope.declaredVars.add(varName);
            scope.hoistedVars.add(varName);
          }
          return `(${varName} = ${rhs})`;
        }
        return `(${compileLvalue(leftNode, scope)} = ${rhs})`;
      }

      case "augmented_assignment_expression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1];
        if (!leftNode || !rightNode) {
          throw new UnsupportedPhpAstConstructError(
            "augmented_assignment",
            line,
            node.text
          );
        }
        const opRaw = params.sourceCode
          .slice(leftNode.endIndex, rightNode.startIndex)
          .trim();
        const lhs = compileLvalue(leftNode, scope);
        const rhs = compileExpr(rightNode, scope);
        if (opRaw === ".=") {
          return `(${lhs} = String(${lhs} ?? "") + String(${rhs} ?? ""))`;
        }
        return `(${lhs} ${opRaw} ${rhs})`;
      }

      case "update_expression": {
        return node.text.replace(/\$([A-Za-z0-9_]+)/g, (_m, v: string) =>
          cleanPhpVarName(v)
        );
      }

      case "array_creation_expression": {
        const elements = node.namedChildren.filter(
          (c) => c.type === "array_element_initializer"
        );
        const isAssociative = elements.some((el) => el.text.includes("=>"));
        if (!isAssociative) {
          const items = elements.map((el) => {
            const valNode = el.namedChildren[0];
            return valNode ? compileExpr(valNode, scope) : "null";
          });
          return `[${items.join(", ")}]`;
        }
        const props = elements.map((el) => {
          if (el.namedChildren.length >= 2) {
            const k = compileExpr(el.namedChildren[0]!, scope);
            const v = compileExpr(el.namedChildren[1]!, scope);
            return `[${k}]: ${v}`;
          }
          const valNode = el.namedChildren[0];
          return valNode ? `...(${compileExpr(valNode, scope)})` : "";
        });
        return `{ ${props.filter(Boolean).join(", ")} }`;
      }

      case "isset_intrinsic": {
        const checks = node.namedChildren.map((arg) => {
          const expr = compileExpr(arg, scope);
          return `(${expr} !== undefined && ${expr} !== null)`;
        });
        return checks.length > 0 ? `(${checks.join(" && ")})` : "false";
      }

      case "empty_intrinsic": {
        const arg = node.namedChildren[0];
        if (!arg) return "true";
        const expr = compileExpr(arg, scope);
        return `(!${expr} || ${expr} === "0" || (Array.isArray(${expr}) && ${expr}.length === 0))`;
      }

      case "argument": {
        const inner = node.namedChildren[0];
        if (!inner) return "undefined";
        return compileExpr(inner, scope);
      }

      case "function_call_expression": {
        const fnNode = node.childForFieldName("function") ?? node.namedChildren[0];
        const argsNode = node.childForFieldName("arguments") ?? node.namedChildren[1];
        const fnName = fnNode?.text ?? "";
        const lowerFn = fnName.toLowerCase();
        const rawArgs = argsNode?.namedChildren ?? [];
        const compiledArgs = rawArgs.map((a) => compileExpr(a, scope));

        switch (lowerFn) {
          case "isset": {
            const checks = compiledArgs.map(
              (expr) => `(${expr} !== undefined && ${expr} !== null)`
            );
            return checks.length > 0 ? `(${checks.join(" && ")})` : "false";
          }
          case "empty": {
            const expr = compiledArgs[0] ?? "undefined";
            return `(!${expr} || ${expr} === "0" || (Array.isArray(${expr}) && ${expr}.length === 0))`;
          }
          case "file_get_contents":
            if (/php:\/\/input/i.test(rawArgs[0]?.text ?? "")) {
              return "rawRequestBody";
            }
            return `(await phpFileGetContents(String(${compiledArgs[0] ?? '""'}), env, request.url))`;
          case "file_put_contents":
            return `(await phpFilePutContents(String(${compiledArgs[0] ?? '""'}), String(${compiledArgs[1] ?? '""'}), env))`;
          case "move_uploaded_file":
            return `(await phpMoveUploadedFile(String(${compiledArgs[0] ?? '""'}), String(${compiledArgs[1] ?? '""'}), uploadedFiles, env))`;
          case "file_exists":
          case "is_file":
            return `((await phpFileGetContents(String(${compiledArgs[0] ?? '""'}), env, request.url)) !== false)`;
          case "session_start":
            return `(await phpSessionStart(request, env, sessionState))`;
          case "session_unset":
            return `(sessionState.data = {}, true)`;
          case "session_destroy":
            return `(await phpSessionDestroy(env, sessionState))`;
          case "session_regenerate_id":
            return `(sessionState.id = crypto.randomUUID(), sessionState.dirty = true, true)`;
          case "session_write_close":
            return `(await phpSessionCommit(env, sessionState, responseHeaders))`;
          case "http_build_query":
            return `phpHttpBuildQuery(${compiledArgs[0] ?? "{}"})`;
          case "curl_init":
            return `phpCurlInit(${compiledArgs[0] ?? "undefined"})`;
          case "curl_setopt":
            return `phpCurlSetOpt(${compiledArgs[0]}, ${compiledArgs[1]}, ${compiledArgs[2]})`;
          case "curl_setopt_array":
            return `phpCurlSetOptArray(${compiledArgs[0]}, ${compiledArgs[1]})`;
          case "curl_exec":
            return `(await phpCurlExec(${compiledArgs[0]}))`;
          case "curl_getinfo":
            return `phpCurlGetInfo(${compiledArgs[0]}, ${compiledArgs[1] ?? "undefined"})`;
          case "curl_error":
            return `((${compiledArgs[0]})?.lastError ?? "")`;
          case "curl_close":
            return `undefined`;
          case "preg_match": {
            const pat = compiledArgs[0] ?? '""';
            const subj = compiledArgs[1] ?? '""';
            const thirdArgInner = rawArgs[2]?.namedChildren[0];
            if (thirdArgInner && thirdArgInner.type === "variable_name") {
              const outVar = cleanPhpVarName(thirdArgInner.text);
              if (!scope.declaredVars.has(outVar)) {
                scope.declaredVars.add(outVar);
                scope.hoistedVars.add(outVar);
              }
              return `phpPregMatch(String(${pat}), String(${subj}), (m) => { ${outVar} = m; })`;
            }
            return `phpPregMatch(String(${pat}), String(${subj}))`;
          }
          case "preg_replace":
            return `phpPregReplace(String(${compiledArgs[0] ?? '""'}), String(${compiledArgs[1] ?? '""'}), String(${compiledArgs[2] ?? '""'}))`;
          case "parse_url":
            return `phpParseUrl(String(${compiledArgs[0] ?? '""'})${compiledArgs[1] ? `, Number(${compiledArgs[1]})` : ""})`;
          case "filter_var":
            return `phpFilterVar(${compiledArgs[0] ?? "null"}, Number(${compiledArgs[1] ?? "0"}))`;
          case "json_encode":
            return `phpJsonEncode(${compiledArgs[0] ?? "null"}${compiledArgs[1] ? `, Number(${compiledArgs[1]})` : ""})`;
          case "json_decode":
            return `phpJsonDecode(String(${compiledArgs[0] ?? '"null"'}))`;
          case "header":
            return `applyPhpHeader(responseHeaders, statusHolder, String(${compiledArgs[0] ?? '""'}))`;
          case "http_response_code":
            return `(statusHolder.code = Number(${compiledArgs[0] ?? "200"}))`;
          case "strlen":
            return `String(${compiledArgs[0] ?? '""'}).length`;
          case "strtolower":
            return `String(${compiledArgs[0] ?? '""'}).toLowerCase()`;
          case "strtoupper":
            return `String(${compiledArgs[0] ?? '""'}).toUpperCase()`;
          case "trim":
            return `phpTrim(String(${compiledArgs[0] ?? '""'})${compiledArgs[1] ? `, String(${compiledArgs[1]})` : ""})`;
          case "ltrim":
            return `phpLtrim(String(${compiledArgs[0] ?? '""'})${compiledArgs[1] ? `, String(${compiledArgs[1]})` : ""})`;
          case "rtrim":
            return `phpRtrim(String(${compiledArgs[0] ?? '""'})${compiledArgs[1] ? `, String(${compiledArgs[1]})` : ""})`;
          case "str_replace":
            return `String(${compiledArgs[2] ?? '""'}).split(String(${compiledArgs[0] ?? '""'})).join(String(${compiledArgs[1] ?? '""'}))`;
          case "substr":
            return compiledArgs[2]
              ? `String(${compiledArgs[0] ?? '""'}).substr(Number(${compiledArgs[1] ?? "0"}), Number(${compiledArgs[2]}))`
              : `String(${compiledArgs[0] ?? '""'}).slice(Number(${compiledArgs[1] ?? "0"}))`;
          case "strpos":
            return `((i) => (i === -1 ? false : i))(String(${compiledArgs[0] ?? '""'}).indexOf(String(${compiledArgs[1] ?? '""'})))`;
          case "stripos":
            return `((i) => (i === -1 ? false : i))(String(${compiledArgs[0] ?? '""'}).toLowerCase().indexOf(String(${compiledArgs[1] ?? '""'}).toLowerCase()))`;
          case "urlencode":
          case "rawurlencode":
            return `encodeURIComponent(String(${compiledArgs[0] ?? '""'}))`;
          case "urldecode":
          case "rawurldecode":
            return `decodeURIComponent(String(${compiledArgs[0] ?? '""'}))`;
          case "base64_encode":
            return `btoa(String(${compiledArgs[0] ?? '""'}))`;
          case "base64_decode":
            return `atob(String(${compiledArgs[0] ?? '""'}))`;
          case "rand":
          case "mt_rand":
            return `phpRand(${compiledArgs[0] ?? "0"}, ${compiledArgs[1] ?? "2147483647"})`;
          case "time":
            return `Math.floor(Date.now() / 1000)`;
          case "intval":
            return `(parseInt(String(${compiledArgs[0] ?? '"0"'}), 10) || 0)`;
          case "floatval":
            return `(parseFloat(String(${compiledArgs[0] ?? '"0"'})) || 0)`;
          case "is_array":
            return `(Array.isArray(${compiledArgs[0] ?? "null"}) || (typeof ${compiledArgs[0] ?? "null"} === "object" && ${compiledArgs[0] ?? "null"} !== null))`;
          case "is_string":
            return `(typeof ${compiledArgs[0] ?? "null"} === "string")`;
          case "is_numeric":
            return `(!Number.isNaN(Number(${compiledArgs[0] ?? "NaN"})))`;
          case "count":
          case "sizeof": {
            const target = compiledArgs[0] ?? "[]";
            return `(Array.isArray(${target}) ? ${target}.length : Object.keys(${target} ?? {}).length)`;
          }
          case "htmlspecialchars":
          case "htmlentities":
            return `escapeHtml(String(${compiledArgs[0] ?? '""'}))`;
          case "implode":
          case "join":
            return `(${compiledArgs[1] ?? "[]"}).join(String(${compiledArgs[0] ?? '""'}))`;
          case "explode":
            return `String(${compiledArgs[1] ?? '""'}).split(String(${compiledArgs[0] ?? '""'}))`;
          case "in_array": {
            const needle = compiledArgs[0] ?? "undefined";
            const haystack = compiledArgs[1] ?? "[]";
            const strict = compiledArgs[2];
            if (strict) {
              return `(Array.isArray(${haystack}) && (${strict} ? (${haystack}).includes(${needle}) : (${haystack}).some((x: any) => x == ${needle})))`;
            }
            return `(Array.isArray(${haystack}) && (${haystack}).some((x: any) => x == ${needle}))`;
          }
          case "array_keys":
            return `Object.keys(${compiledArgs[0] ?? "{}"})`;
          case "array_values":
            return `Object.values(${compiledArgs[0] ?? "{}"})`;
          case "basename":
            return `String(${compiledArgs[0] ?? '""'}).split("/").pop() ?? ""`;
          case "dirname":
            return `String(${compiledArgs[0] ?? '""'}).split("/").slice(0, -1).join("/")`;
          default: {
            if (definedFunctionNames.has(fnName)) {
              return `(await ${fnName}(${compiledArgs.join(", ")}))`;
            }
            throw new UnsupportedPhpAstConstructError(
              `function_call:${fnName}`,
              line,
              node.text
            );
          }
        }
      }

      default:
        throw new UnsupportedPhpAstConstructError(node.type, line, node.text);
    }
  }

  function compileStatement(
    node: PhpSyntaxNode,
    scope: PhpCompileScope,
    indent = "  "
  ): string[] {
    const line = node.startPosition.row + 1;

    switch (node.type) {
      case "php_tag": {
        inShortEcho = node.text.trim() === "<?=";
        return [];
      }

      case "comment":
        return [];

      case "text_interpolation": {
        const out: string[] = [];
        let nextShortEcho = false;
        for (const child of node.namedChildren) {
          if (child.type === "text" && child.text.length > 0) {
            out.push(`${indent}outputChunks.push(${JSON.stringify(child.text)});`);
          } else if (child.type === "php_tag") {
            nextShortEcho = child.text.trim() === "<?=";
          }
        }
        inShortEcho = nextShortEcho;
        return out;
      }

      case "text": {
        if (node.text.length === 0) return [];
        return [`${indent}outputChunks.push(${JSON.stringify(node.text)});`];
      }

      case "echo_statement": {
        const out: string[] = [];
        for (const exprNode of node.namedChildren) {
          const expr = compileExpr(exprNode, scope);
          out.push(`${indent}outputChunks.push(String(${expr} ?? ""));`);
        }
        return out;
      }

      case "unset_statement": {
        const out: string[] = [];
        for (const targetNode of node.namedChildren) {
          if (targetNode.type === "subscript_expression") {
            const base = targetNode.namedChildren[0];
            const idx = targetNode.namedChildren[1];
            if (base && idx) {
              const baseExpr = compileLvalue(base, scope);
              const idxExpr = compileExpr(idx, scope);
              out.push(
                `${indent}if (${baseExpr} && typeof ${baseExpr} === "object") delete (${baseExpr})[${idxExpr}];`
              );
            }
          } else if (targetNode.type === "variable_name") {
            const varName = compileLvalue(targetNode, scope);
            out.push(`${indent}${varName} = undefined;`);
          }
        }
        return out;
      }

      case "exit_statement": {
        const out: string[] = [];
        const argNode = node.namedChildren[0];
        if (argNode) {
          const expr = compileExpr(argNode, scope);
          out.push(
            `${indent}{ const __exitVal: any = ${expr}; if (typeof __exitVal !== "number") outputChunks.push(String(__exitVal ?? "")); }`
          );
        }
        out.push(`${indent}return await finalizeResponse();`);
        return out;
      }

      case "expression_statement": {
        const exprNode = node.namedChildren[0];
        if (!exprNode) return [];

        if (inShortEcho) {
          inShortEcho = false;
          const expr = compileExpr(exprNode, scope);
          return [`${indent}outputChunks.push(String(${expr} ?? ""));`];
        }

        if (exprNode.type === "assignment_expression") {
          const leftNode = exprNode.childForFieldName("left") ?? exprNode.namedChildren[0];
          const rightNode = exprNode.childForFieldName("right") ?? exprNode.namedChildren[1];
          if (leftNode?.type === "variable_name" && !leftNode.text.startsWith("$_") && rightNode) {
            const varName = cleanPhpVarName(leftNode.text);
            const rhs = compileExpr(rightNode, scope);
            if (!scope.declaredVars.has(varName)) {
              scope.declaredVars.add(varName);
              return [`${indent}let ${varName}: any = ${rhs};`];
            }
            return [`${indent}${varName} = ${rhs};`];
          }
        }
        return [`${indent}${compileExpr(exprNode, scope)};`];
      }

      case "return_statement": {
        const exprNode = node.namedChildren[0];
        if (!exprNode) return [`${indent}return;`];
        return [`${indent}return ${compileExpr(exprNode, scope)};`];
      }

      case "compound_statement": {
        const out: string[] = [];
        for (const child of node.namedChildren) {
          out.push(...compileStatement(child, scope, indent));
        }
        return out;
      }

      case "if_statement": {
        const condNode = node.childForFieldName("condition");
        const bodyNode = node.childForFieldName("body");
        if (!condNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError("if_statement", line, node.text);
        }
        const out: string[] = [`${indent}if (${compileExpr(condNode, scope)}) {`];
        out.push(...compileStatement(bodyNode, scope, `${indent}  `));
        out.push(`${indent}}`);

        for (const child of node.namedChildren) {
          if (child.type === "else_if_clause") {
            const eiCond = child.childForFieldName("condition");
            const eiBody = child.childForFieldName("body");
            if (eiCond && eiBody) {
              out[out.length - 1] += ` else if (${compileExpr(eiCond, scope)}) {`;
              out.push(...compileStatement(eiBody, scope, `${indent}  `));
              out.push(`${indent}}`);
            }
          } else if (child.type === "else_clause") {
            const elBody = child.childForFieldName("body") ?? child.namedChildren[0];
            if (elBody) {
              out[out.length - 1] += ` else {`;
              out.push(...compileStatement(elBody, scope, `${indent}  `));
              out.push(`${indent}}`);
            }
          }
        }
        return out;
      }

      case "foreach_statement": {
        const collectionNode = node.namedChildren[0];
        const secondNode = node.namedChildren[1];
        const bodyNode =
          node.childForFieldName("body") ??
          node.namedChildren[node.namedChildren.length - 1];
        if (!collectionNode || !secondNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError(
            "foreach_statement",
            line,
            node.text
          );
        }
        const colExpr = compileExpr(collectionNode, scope);
        if (secondNode.type === "pair") {
          const kNode = secondNode.namedChildren[0];
          const vNode = secondNode.namedChildren[1];
          const kName = cleanPhpVarName(kNode?.text ?? "k");
          const vName = cleanPhpVarName(vNode?.text ?? "v");
          scope.declaredVars.add(kName);
          scope.declaredVars.add(vName);
          const out = [
            `${indent}for (const [${kName}, ${vName}] of Object.entries(${colExpr} ?? {})) {`
          ];
          out.push(...compileStatement(bodyNode, scope, `${indent}  `));
          out.push(`${indent}}`);
          return out;
        }
        const vName = cleanPhpVarName(secondNode.text);
        scope.declaredVars.add(vName);
        const out = [
          `${indent}for (const ${vName} of Object.values(${colExpr} ?? [])) {`
        ];
        out.push(...compileStatement(bodyNode, scope, `${indent}  `));
        out.push(`${indent}}`);
        return out;
      }

      case "while_statement": {
        const condNode = node.childForFieldName("condition") ?? node.namedChildren[0];
        const bodyNode = node.childForFieldName("body") ?? node.namedChildren[1];
        if (!condNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError(
            "while_statement",
            line,
            node.text
          );
        }
        const out = [`${indent}while (${compileExpr(condNode, scope)}) {`];
        out.push(...compileStatement(bodyNode, scope, `${indent}  `));
        out.push(`${indent}}`);
        return out;
      }

      case "for_statement": {
        const initNode = node.namedChildren[0];
        const condNode = node.namedChildren[1];
        const updateNode = node.namedChildren[2];
        const bodyNode = node.childForFieldName("body") ?? node.namedChildren[3];
        if (!initNode || !condNode || !updateNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError("for_statement", line, node.text);
        }
        const initCode = compileStatement(
          initNode.type === "assignment_expression"
            ? ({
                type: "expression_statement",
                namedChildren: [initNode],
                startPosition: initNode.startPosition
              } as unknown as PhpSyntaxNode)
            : initNode,
          scope,
          indent
        );
        const out = [
          ...initCode,
          `${indent}for (; ${compileExpr(condNode, scope)}; ${compileExpr(updateNode, scope)}) {`
        ];
        out.push(...compileStatement(bodyNode, scope, `${indent}  `));
        out.push(`${indent}}`);
        return out;
      }

      case "function_definition": {
        const nameNode = node.childForFieldName("name");
        const paramsNode = node.childForFieldName("parameters");
        const bodyNode = node.childForFieldName("body");
        if (!nameNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError(
            "function_definition",
            line,
            node.text
          );
        }
        const fnScope: PhpCompileScope = {
          declaredVars: new Set(),
          hoistedVars: new Set()
        };
        const fnParams: string[] = [];
        for (const p of paramsNode?.namedChildren ?? []) {
          const varNode = p.childForFieldName("name");
          if (varNode) {
            const pName = cleanPhpVarName(varNode.text);
            fnScope.declaredVars.add(pName);
            const defaultNode = p.childForFieldName("default_value");
            if (defaultNode) {
              fnParams.push(`${pName}: any = ${compileExpr(defaultNode, fnScope)}`);
            } else {
              fnParams.push(`${pName}: any`);
            }
          }
        }
        const bodyLines = compileStatement(bodyNode, fnScope, "  ");
        const fnHoists = [...fnScope.hoistedVars].map(
          (v) => `  let ${v}: any = undefined;`
        );
        const fnLines = [
          `async function ${nameNode.text}(${fnParams.join(", ")}): Promise<any> {`,
          ...fnHoists,
          ...bodyLines,
          `}`
        ];
        helperFunctions.push(fnLines.join("\n"));
        return [];
      }

      default:
        throw new UnsupportedPhpAstConstructError(node.type, line, node.text);
    }
  }

  for (const child of root.namedChildren) {
    mainLines.push(...compileStatement(child, mainScope, "  "));
  }

  const mainHoists = [...mainScope.hoistedVars].map(
    (v) => `  let ${v}: any = undefined;`
  );

  const lines: string[] = [
    `// Deterministically migrated from ${params.sourcePath} via Tree-sitter PHP AST`,
    `import type { Env, ExecutionContext } from "${params.envImportPath}";`,
    ``,
    `function escapeHtml(input: string): string {`,
    `  return input`,
    `    .replace(/&/g, "&amp;")`,
    `    .replace(/</g, "&lt;")`,
    `    .replace(/>/g, "&gt;")`,
    `    .replace(/"/g, "&quot;")`,
    `    .replace(/'/g, "&#039;");`,
    `}`,
    ``,
    `function phpJsonEncode(value: unknown, flags = 0): string {`,
    `  let out = JSON.stringify(value, null, (flags & 128) ? 2 : undefined) ?? "null";`,
    `  if (flags & 1) out = out.replace(/</g, "\\\\u003C").replace(/>/g, "\\\\u003E");`,
    `  if (flags & 2) out = out.replace(/&/g, "\\\\u0026");`,
    `  if (flags & 4) out = out.replace(/'/g, "\\\\u0027");`,
    `  if (flags & 8) out = out.replace(/\\\\"/g, "\\\\u0022");`,
    `  return out;`,
    `}`,
    ``,
    `function phpJsonDecode(raw: string): any {`,
    `  try { return JSON.parse(raw || "null"); } catch { return null; }`,
    `}`,
    ``,
    `function phpTrim(str: string, chars?: string): string {`,
    `  if (!chars) return str.trim();`,
    `  const esc = chars.replace(/[.*+?^$()|[\\]\\\\-]/g, "\\\\$&");`,
    `  return str.replace(new RegExp("^[" + esc + "]+|[" + esc + "]+$", "g"), "");`,
    `}`,
    ``,
    `function phpLtrim(str: string, chars?: string): string {`,
    `  if (!chars) return str.trimStart();`,
    `  const esc = chars.replace(/[.*+?^$()|[\\]\\\\-]/g, "\\\\$&");`,
    `  return str.replace(new RegExp("^[" + esc + "]+", "g"), "");`,
    `}`,
    ``,
    `function phpRtrim(str: string, chars?: string): string {`,
    `  if (!chars) return str.trimEnd();`,
    `  const esc = chars.replace(/[.*+?^$()|[\\]\\\\-]/g, "\\\\$&");`,
    `  return str.replace(new RegExp("[" + esc + "]+$", "g"), "");`,
    `}`,
    ``,
    `function phpCompilePcre(pattern: string): RegExp {`,
    `  if (pattern.length < 2) return new RegExp(pattern);`,
    `  const delim = pattern[0]!;`,
    `  const closeDelim = delim === "(" ? ")" : delim === "[" ? "]" : delim === "{" ? "}" : delim === "<" ? ">" : delim;`,
    `  const lastIdx = pattern.lastIndexOf(closeDelim);`,
    `  if (lastIdx <= 0) return new RegExp(pattern);`,
    `  const body = pattern.slice(1, lastIdx);`,
    `  const rawFlags = pattern.slice(lastIdx + 1);`,
    `  const jsFlags = [...new Set(rawFlags.split("").filter((f) => "imsu".includes(f)))].join("");`,
    `  return new RegExp(body, jsFlags);`,
    `}`,
    ``,
    `function phpPregMatch(pattern: string, subject: string, onMatch?: (matches: string[]) => void): number {`,
    `  const re = phpCompilePcre(pattern);`,
    `  const m = re.exec(subject);`,
    `  if (!m) {`,
    `    if (onMatch) onMatch([]);`,
    `    return 0;`,
    `  }`,
    `  if (onMatch) onMatch(Array.from(m).map((v) => v ?? ""));`,
    `  return 1;`,
    `}`,
    ``,
    `function phpPregReplace(pattern: string, replacement: string, subject: string): string {`,
    `  const base = phpCompilePcre(pattern);`,
    `  const flags = base.flags.includes("g") ? base.flags : base.flags + "g";`,
    `  return subject.replace(new RegExp(base.source, flags), replacement);`,
    `}`,
    ``,
    `function phpParseUrl(input: string, component?: number): any {`,
    `  try {`,
    `    const u = new URL(input);`,
    `    const parts: Record<string, any> = {};`,
    `    if (u.protocol) parts.scheme = u.protocol.replace(/:$/, "");`,
    `    if (u.hostname) parts.host = u.hostname;`,
    `    if (u.port) parts.port = Number(u.port);`,
    `    if (u.username) parts.user = decodeURIComponent(u.username);`,
    `    if (u.password) parts.pass = decodeURIComponent(u.password);`,
    `    if (u.pathname) parts.path = u.pathname;`,
    `    if (u.search) parts.query = u.search.slice(1);`,
    `    if (u.hash) parts.fragment = u.hash.slice(1);`,
    `    if (component === undefined) return parts;`,
    `    const map = ["scheme", "host", "port", "user", "pass", "path", "query", "fragment"];`,
    `    return parts[map[component] ?? ""] ?? null;`,
    `  } catch {`,
    `    return false;`,
    `  }`,
    `}`,
    ``,
    `function phpFilterVar(value: unknown, filter: number): any {`,
    `  const str = String(value ?? "");`,
    `  if (filter === 273) {`,
    `    try {`,
    `      const u = new URL(str);`,
    `      return u.protocol && u.hostname ? str : false;`,
    `    } catch {`,
    `      return false;`,
    `    }`,
    `  }`,
    `  if (filter === 274) {`,
    `    return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(str) ? str : false;`,
    `  }`,
    `  if (filter === 257) {`,
    `    return /^-?\\d+$/.test(str.trim()) ? Number(str.trim()) : false;`,
    `  }`,
    `  return str;`,
    `}`,
    ``,
    `function phpRand(min = 0, max = 2147483647): number {`,
    `  const lo = Math.ceil(Number(min));`,
    `  const hi = Math.floor(Number(max));`,
    `  return Math.floor(Math.random() * (hi - lo + 1)) + lo;`,
    `}`,
    ``,
    `function phpHttpBuildQuery(data: unknown): string {`,
    `  if (!data || typeof data !== "object") return "";`,
    `  const params = new URLSearchParams();`,
    `  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {`,
    `    if (v !== undefined && v !== null) params.append(k, String(v));`,
    `  }`,
    `  return params.toString();`,
    `}`,
    ``,
    `interface PhpCurlHandle {`,
    `  url: string;`,
    `  method: string;`,
    `  headers: Headers;`,
    `  body?: string;`,
    `  isFormEncoded?: boolean;`,
    `  timeoutMs?: number;`,
    `  redirect: RequestRedirect;`,
    `  lastStatus: number;`,
    `  lastError: string;`,
    `}`,
    `function phpCurlInit(url?: unknown): PhpCurlHandle {`,
    `  return { url: String(url ?? ""), method: "GET", headers: new Headers(), redirect: "manual", lastStatus: 0, lastError: "" };`,
    `}`,
    `function phpCurlSetOpt(ch: PhpCurlHandle, option: unknown, value: unknown): boolean {`,
    `  switch (String(option)) {`,
    `    case "CURLOPT_URL": ch.url = String(value); break;`,
    `    case "CURLOPT_POST": if (value) ch.method = "POST"; break;`,
    `    case "CURLOPT_CUSTOMREQUEST": ch.method = String(value).toUpperCase(); break;`,
    `    case "CURLOPT_POSTFIELDS":`,
    `      if (value && typeof value === "object" && !(value instanceof URLSearchParams)) {`,
    `        ch.body = phpHttpBuildQuery(value);`,
    `        ch.isFormEncoded = true;`,
    `      } else {`,
    `        ch.body = value instanceof URLSearchParams ? value.toString() : String(value ?? "");`,
    `        ch.isFormEncoded = !ch.body.trim().startsWith("{") && !ch.body.trim().startsWith("[");`,
    `      }`,
    `      break;`,
    `    case "CURLOPT_TIMEOUT": ch.timeoutMs = Number(value) * 1000; break;`,
    `    case "CURLOPT_TIMEOUT_MS": ch.timeoutMs = Number(value); break;`,
    `    case "CURLOPT_FOLLOWLOCATION": ch.redirect = value ? "follow" : "manual"; break;`,
    `    case "CURLOPT_USERAGENT": ch.headers.set("User-Agent", String(value)); break;`,
    `    case "CURLOPT_HTTPHEADER":`,
    `      if (Array.isArray(value)) {`,
    `        for (const h of value) {`,
    `          const i = String(h).indexOf(":");`,
    `          if (i > 0) ch.headers.set(String(h).slice(0, i).trim(), String(h).slice(i + 1).trim());`,
    `        }`,
    `      }`,
    `      break;`,
    `  }`,
    `  return true;`,
    `}`,
    `function phpCurlSetOptArray(ch: PhpCurlHandle, opts: Record<string, unknown>): boolean {`,
    `  if (opts && typeof opts === "object") {`,
    `    for (const [k, v] of Object.entries(opts)) phpCurlSetOpt(ch, k, v);`,
    `  }`,
    `  return true;`,
    `}`,
    `async function phpCurlExec(ch: PhpCurlHandle): Promise<string | false> {`,
    `  try {`,
    `    const hdrs = new Headers(ch.headers);`,
    `    if (ch.body !== undefined && ch.isFormEncoded && !hdrs.has("Content-Type")) {`,
    `      hdrs.set("Content-Type", "application/x-www-form-urlencoded");`,
    `    }`,
    `    const r = await fetch(ch.url, {`,
    `      method: ch.method,`,
    `      headers: hdrs,`,
    `      body: ch.method === "GET" || ch.method === "HEAD" ? undefined : ch.body,`,
    `      redirect: ch.redirect,`,
    `      signal: ch.timeoutMs ? AbortSignal.timeout(ch.timeoutMs) : undefined`,
    `    });`,
    `    ch.lastStatus = r.status;`,
    `    return await r.text();`,
    `  } catch (e) {`,
    `    ch.lastError = e instanceof Error ? e.message : String(e);`,
    `    return false;`,
    `  }`,
    `}`,
    `function phpCurlGetInfo(ch: PhpCurlHandle, key: unknown): number {`,
    `  const k = String(key);`,
    `  return k === "CURLINFO_HTTP_CODE" || k === "CURLINFO_RESPONSE_CODE" ? ch.lastStatus : 0;`,
    `}`,
    ``,
    `// Cloudflare D1 runtime adapter for PHP PDO prepared statements`,
    `function phpRewriteNamedParamsToD1(sql: string, params?: Record<string, unknown> | unknown[]): { sql: string; values: unknown[] } {`,
    `  if (!params) return { sql, values: [] };`,
    `  if (Array.isArray(params)) return { sql, values: params };`,
    `  const values: unknown[] = [];`,
    `  const rewritten = sql.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {`,
    `    const val = Object.prototype.hasOwnProperty.call(params, ":" + name) ? params[":" + name] : params[name];`,
    `    values.push(val ?? null);`,
    `    return "?" + String(values.length);`,
    `  });`,
    `  return { sql: rewritten, values };`,
    `}`,
    `function phpCreatePdoD1Bridge(env: Env) {`,
    `  const db = (env as unknown as { DB?: { prepare(sql: string): any } }).DB;`,
    `  const makeStmt = (sqlText: string) => {`,
    `    let rows: any[] = [];`,
    `    let cursor = 0;`,
    `    let changes = 0;`,
    `    const stmtObj = {`,
    `      async execute(params?: Record<string, unknown> | unknown[]) {`,
    `        if (!db) throw new Error("Cloudflare D1 binding 'DB' is not configured in wrangler.jsonc");`,
    `        const { sql, values } = phpRewriteNamedParamsToD1(sqlText, params);`,
    `        let prepared = db.prepare(sql);`,
    `        if (values.length > 0) prepared = prepared.bind(...values);`,
    `        const isSelect = /^\\s*(?:SELECT|PRAGMA|WITH)\\b/i.test(sql);`,
    `        if (isSelect) {`,
    `          const res = await prepared.all();`,
    `          rows = Array.isArray(res?.results) ? res.results : [];`,
    `          cursor = 0;`,
    `          changes = rows.length;`,
    `        } else {`,
    `          const res = await prepared.run();`,
    `          rows = [];`,
    `          changes = Number(res?.meta?.changes ?? 0);`,
    `        }`,
    `        return true;`,
    `      },`,
    `      async fetchAll(_mode?: unknown) { return rows; },`,
    `      async fetch(_mode?: unknown) { return cursor < rows.length ? rows[cursor++] : false; },`,
    `      async fetchColumn(colIdx = 0) {`,
    `        const row = cursor < rows.length ? rows[cursor++] : null;`,
    `        if (!row) return false;`,
    `        return Object.values(row)[Number(colIdx)] ?? false;`,
    `      },`,
    `      async rowCount() { return changes; }`,
    `    };`,
    `    return stmtObj;`,
    `  };`,
    `  return {`,
    `    async prepare(sqlText: string) { return makeStmt(String(sqlText)); },`,
    `    async query(sqlText: string) { const s = makeStmt(String(sqlText)); await s.execute(); return s; },`,
    `    async exec(sqlText: string) { const s = makeStmt(String(sqlText)); await s.execute(); return await s.rowCount(); }`,
    `  };`,
    `}`,
    ``,
    `// Cloudflare Workers KV runtime adapter for PHP $_SESSION`,
    `interface PhpSessionState { id: string; started: boolean; dirty: boolean; destroyed: boolean; data: Record<string, any>; }`,
    `function parseCookieHeader(header: string): Record<string, string> {`,
    `  const out: Record<string, string> = {};`,
    `  for (const part of header.split(";")) {`,
    `    const i = part.indexOf("=");`,
    `    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());`,
    `  }`,
    `  return out;`,
    `}`,
    `async function phpSessionStart(request: Request, env: Env, state: PhpSessionState): Promise<boolean> {`,
    `  state.started = true;`,
    `  const cookies = parseCookieHeader(request.headers.get("cookie") ?? "");`,
    `  const existingId = cookies["wf_sid"];`,
    `  const kv = (env as unknown as { SESSION_KV?: { get(k: string): Promise<string | null> } }).SESSION_KV;`,
    `  if (existingId && /^[A-Za-z0-9_-]{8,128}$/.test(existingId)) {`,
    `    state.id = existingId;`,
    `    if (kv) {`,
    `      const raw = await kv.get("session:" + existingId);`,
    `      if (raw) { try { state.data = JSON.parse(raw); } catch { state.data = {}; } }`,
    `    }`,
    `  } else {`,
    `    state.id = crypto.randomUUID();`,
    `    state.dirty = true;`,
    `  }`,
    `  return true;`,
    `}`,
    `async function phpSessionDestroy(env: Env, state: PhpSessionState): Promise<boolean> {`,
    `  const kv = (env as unknown as { SESSION_KV?: { delete(k: string): Promise<void> } }).SESSION_KV;`,
    `  if (kv && state.id) await kv.delete("session:" + state.id);`,
    `  state.data = {};`,
    `  state.destroyed = true;`,
    `  return true;`,
    `}`,
    `async function phpSessionCommit(env: Env, state: PhpSessionState, headers: Headers): Promise<boolean> {`,
    `  if (!state.started) return false;`,
    `  const kv = (env as unknown as { SESSION_KV?: { put(k: string, v: string, opts?: { expirationTtl?: number }): Promise<void> } }).SESSION_KV;`,
    `  if (state.destroyed) {`,
    `    headers.append("Set-Cookie", "wf_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");`,
    `    return true;`,
    `  }`,
    `  if (kv && state.id) {`,
    `    await kv.put("session:" + state.id, JSON.stringify(state.data), { expirationTtl: 86400 });`,
    `  }`,
    `  if (state.id) {`,
    `    headers.append("Set-Cookie", "wf_sid=" + encodeURIComponent(state.id) + "; Path=/; HttpOnly; SameSite=Lax");`,
    `  }`,
    `  return true;`,
    `}`,
    ``,
    `// Cloudflare Workers Static Assets & R2 runtime adapters for file reads/uploads/writes`,
    `async function phpFileGetContents(pathArg: string, env: Env, requestUrl: string): Promise<string | false> {`,
    `  try {`,
    `    if (/^https?:\\/\\//i.test(pathArg)) {`,
    `      const res = await fetch(pathArg);`,
    `      return res.ok ? await res.text() : false;`,
    `    }`,
    `    const normalized = "/" + pathArg.replace(/^\\/+/, "");`,
    `    const assets = (env as unknown as { ASSETS?: { fetch(r: Request): Promise<Response> } }).ASSETS;`,
    `    if (assets) {`,
    `      const assetRes = await assets.fetch(new Request(new URL(normalized, requestUrl)));`,
    `      if (assetRes.ok) return await assetRes.text();`,
    `    }`,
    `    const storage = (env as unknown as { STORAGE?: { get(k: string): Promise<{ text(): Promise<string> } | null> } }).STORAGE;`,
    `    if (storage) {`,
    `      const obj = await storage.get(normalized.replace(/^\\/+/, ""));`,
    `      if (obj) return await obj.text();`,
    `    }`,
    `    return false;`,
    `  } catch {`,
    `    return false;`,
    `  }`,
    `}`,
    `function sanitizeR2ObjectKey(rawPath: string): string {`,
    `  return rawPath.replace(/\\\\/g, "/").replace(/^\\/+/, "").replace(/\\.\\.\\//g, "").replace(/^var\\/www\\//, "") || ("file-" + crypto.randomUUID());`,
    `}`,
    `async function phpFilePutContents(pathArg: string, content: string, env: Env): Promise<number | false> {`,
    `  const storage = (env as unknown as { STORAGE?: { put(k: string, v: string): Promise<unknown> } }).STORAGE;`,
    `  if (!storage) return false;`,
    `  const key = sanitizeR2ObjectKey(pathArg);`,
    `  await storage.put(key, content);`,
    `  return content.length;`,
    `}`,
    `async function phpMoveUploadedFile(tmpName: string, targetPath: string, uploadedFiles: Record<string, any>, env: Env): Promise<boolean> {`,
    `  const storage = (env as unknown as { STORAGE?: { put(k: string, v: ArrayBuffer, opts?: Record<string, unknown>): Promise<unknown> } }).STORAGE;`,
    `  if (!storage) return false;`,
    `  const entry = Object.values(uploadedFiles).find((f: any) => f && f.tmp_name === tmpName);`,
    `  if (!entry || !entry._file) return false;`,
    `  const key = sanitizeR2ObjectKey(targetPath);`,
    `  await storage.put(key, await entry._file.arrayBuffer(), { httpMetadata: { contentType: entry.type || "application/octet-stream" } });`,
    `  return true;`,
    `}`,
    ``,
    `function applyPhpHeader(headers: Headers, status: { code: number }, rawHeader: string): void {`,
    `  const trimmed = rawHeader.trim();`,
    `  const httpMatch = /^HTTP\\/[0-9.]+\\s+(\\d{3})/i.exec(trimmed);`,
    `  if (httpMatch) {`,
    `    status.code = Number(httpMatch[1]);`,
    `    return;`,
    `  }`,
    `  const idx = trimmed.indexOf(":");`,
    `  if (idx > 0) {`,
    `    const name = trimmed.slice(0, idx).trim();`,
    `    const value = trimmed.slice(idx + 1).trim();`,
    `    headers.set(name, value);`,
    `    if (name.toLowerCase() === "location" && status.code === 200) {`,
    `      status.code = 302;`,
    `    }`,
    `  }`,
    `}`,
    ``,
    `async function parsePostAndFiles(request: Request, rawBody: string, formRequest?: Request): Promise<{ post: Record<string, any>; files: Record<string, any> }> {`,
    `  if (request.method === "GET" || request.method === "HEAD") return { post: {}, files: {} };`,
    `  const ct = (request.headers.get("content-type") ?? "").toLowerCase();`,
    `  try {`,
    `    if (ct.includes("application/json")) {`,
    `      const parsed = JSON.parse(rawBody || "null");`,
    `      return { post: parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : {}, files: {} };`,
    `    }`,
    `    if (ct.includes("multipart/form-data") && formRequest) {`,
    `      const fd = await formRequest.formData();`,
    `      const post: Record<string, any> = {};`,
    `      const files: Record<string, any> = {};`,
    `      fd.forEach((value, key) => {`,
    `        if (typeof value === "string") {`,
    `          post[key] = value;`,
    `        } else {`,
    `          files[key] = { name: value.name, type: value.type, size: value.size, tmp_name: "upload://" + key, error: 0, _file: value };`,
    `        }`,
    `      });`,
    `      return { post, files };`,
    `    }`,
    `    if (ct.includes("application/x-www-form-urlencoded")) {`,
    `      const post: Record<string, any> = {};`,
    `      for (const [key, value] of new URLSearchParams(rawBody)) post[key] = value;`,
    `      return { post, files: {} };`,
    `    }`,
    `  } catch {`,
    `    return { post: {}, files: {} };`,
    `  }`,
    `  return { post: {}, files: {} };`,
    `}`
  ];

  if (helperFunctions.length > 0) {
    lines.push(``, ...helperFunctions);
  }

  lines.push(
    ``,
    `export async function handle(`,
    `  request: Request,`,
    `  env: Env,`,
    `  _ctx: ExecutionContext`,
    `): Promise<Response> {`,
    `  const url = new URL(request.url);`,
    `  const queryParams = url.searchParams;`,
    `  const cookieMap = parseCookieHeader(request.headers.get("cookie") ?? "");`,
    `  const formRequest = request.method === "GET" || request.method === "HEAD" ? undefined : request.clone();`,
    `  const rawRequestBody = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();`,
    `  const { post: postParams, files: uploadedFiles } = await parsePostAndFiles(request, rawRequestBody, formRequest);`,
    `  const sessionState: PhpSessionState = { id: "", started: false, dirty: false, destroyed: false, data: {} };`,
    `  const serverMeta: Record<string, string> = {`,
    `    REQUEST_METHOD: request.method.toUpperCase(),`,
    `    REQUEST_URI: url.pathname + url.search,`,
    `    HTTP_HOST: url.host,`,
    `    QUERY_STRING: url.search.replace(/^\\?/, ""),`,
    `    HTTP_USER_AGENT: request.headers.get("user-agent") ?? ""`,
    `  };`,
    `  const responseHeaders = new Headers({ "Content-Type": "text/html; charset=utf-8" });`,
    `  const statusHolder = { code: 200 };`,
    `  const outputChunks: string[] = [];`,
    `  const finalizeResponse = async (): Promise<Response> => {`,
    `    if (sessionState.started) await phpSessionCommit(env, sessionState, responseHeaders);`,
    `    return new Response(outputChunks.join(""), { status: statusHolder.code, headers: responseHeaders });`,
    `  };`,
    ...mainHoists,
    ``,
    ...mainLines,
    ``,
    `  return await finalizeResponse();`,
    `}`
  );

  return lines.join("\n") + "\n";
}

export function generateManualMigrationStubTs(params: {
  sourcePath: string;
  envImportPath: string;
  reasons: string[];
}): string {
  return [
    `// Manual Migration Required — Original source preserved at original-source/${params.sourcePath}`,
    `import type { Env, ExecutionContext } from "${params.envImportPath}";`,
    ``,
    `const UNRESOLVED_MIGRATION_ITEMS = ${JSON.stringify(params.reasons, null, 2)};`,
    ``,
    `export async function handle(`,
    `  _request: Request,`,
    `  _env: Env,`,
    `  _ctx: ExecutionContext`,
    `): Promise<Response> {`,
    `  return new Response(`,
    `    JSON.stringify({`,
    `      error: "MANUAL_MIGRATION_REQUIRED",`,
    `      sourceFile: ${JSON.stringify(params.sourcePath)},`,
    `      reasons: UNRESOLVED_MIGRATION_ITEMS`,
    `    }),`,
    `    {`,
    `      status: 501,`,
    `      headers: { "Content-Type": "application/json; charset=utf-8" }`,
    `    }`,
    `  );`,
    `}`,
    ``
  ].join("\n");
}

function computeRelativeEnvImport(targetFile: string): string {
  const fromDir = path.posix.dirname(targetFile);
  let rel = path.posix.relative(fromDir, "src/lib/env.js");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

export class PhpNativeAdapter implements FrameworkAdapter {
  public readonly id = "php-native" as const;
  public readonly name = "PHP Native";
  public readonly priority = "P1" as const;
  public readonly supportedFeatures = [
    "$_GET -> URLSearchParams, $_POST -> form/JSON, php://input -> request.text(), $_SERVER -> Request metadata",
    "header() & http_response_code() -> Workers Response Headers & status",
    "Standard HTTP cURL (curl_init / curl_setopt_array / curl_exec / curl_getinfo) -> Web Standard fetch()",
    "PDO MySQL/SQLite prepared statements -> Cloudflare D1 binding (env.DB)",
    "session_start() & $_SESSION -> Cloudflare Workers KV (env.SESSION_KV) + HTTP-only cookies",
    "$_FILES, move_uploaded_file(), file_put_contents() -> Cloudflare R2 binding (env.STORAGE)",
    "Read-only file_get_contents() -> Workers Static Assets (env.ASSETS.fetch) / Web fetch()",
    "Apache .htaccess RewriteRule -> Workers router URL rewrites"
  ];
  public readonly unsupportedFeatures = [
    "Direct mysqli / pg_* drivers without D1 or Hyperdrive refactoring",
    "Complex OOP PHP class hierarchies and dynamic include/require graphs",
    "OS command execution (exec, shell_exec, system, proc_open)"
  ];

  async detect(project: ProjectContext): Promise<DetectionResult> {
    const phpCount = project.languages.php ?? 0;
    const isLaravel = project.files.some((f) => f.relativePath === "artisan");
    const detected = phpCount > 0 && !isLaravel;
    return {
      adapterId: this.id,
      adapterName: this.name,
      detected,
      confidence: detected ? "high" : "low",
      priority: this.priority,
      evidence: detected ? [`Detected ${phpCount} native PHP file(s)`] : []
    };
  }

  async analyze(project: ProjectContext): Promise<AnalysisResult> {
    return {
      projectId: project.projectId,
      detectedLanguages: project.languages,
      primaryFramework: this.id,
      frameworks: project.detectedFrameworks,
      dependencies: project.dependencies,
      entrypoints: project.entrypoints,
      routes: [],
      issues: [],
      issueCounts: {
        compatible: 0,
        requiresMigration: project.files.length,
        unsupported: 0
      },
      databaseMappings: [],
      storageMappings: [],
      summary: `PHP Native project (${project.files.length} file(s)).`
    };
  }

  async plan(project: ProjectContext): Promise<MigrationPlan> {
    return {
      projectId: project.projectId,
      adapterId: this.id,
      mode: project.config.mode,
      tasks: [],
      bindings: {
        staticAssets: false,
        nodejsCompat: false,
        spaFallback: false,
        d1Databases: [],
        hyperdriveConfigs: [],
        r2Buckets: [],
        kvNamespaces: [],
        durableObjects: [],
        envVars: []
      },
      manualActionItems: []
    };
  }

  async transform(
    project: ProjectContext,
    _plan: MigrationPlan
  ): Promise<TransformationResult> {
    const logs: TransformationLogEntry[] = [];
    const patches: FileTransformationPatch[] = [];

    for (const file of project.files) {
      if (shouldCopyAsPublicAsset(project, file)) {
        patches.push(transformStaticAssetFile(file, logs));
        continue;
      }

      if (file.language === "php" && file.content !== undefined) {
        const handlerSlug = file.relativePath
          .replace(/^public\//, "")
          .replace(/\.php$/i, "")
          .replace(/[^a-zA-Z0-9/_-]/g, "_");
        const targetFile = `src/handlers/${handlerSlug}.ts`;
        const envImportPath = computeRelativeEnvImport(targetFile);

        const phpAnalysis = await analyzePhpSource(file.content, file.relativePath);
        if (!phpAnalysis.deterministicConvertible) {
          logs.push({
            timestamp: new Date().toISOString(),
            stage: "php-deterministic",
            level: "warn",
            filePath: file.relativePath,
            message: `PHP file uses unsupported constructs (${phpAnalysis.nonDeterministicReasons.join(
              "; "
            )}); emitting safe manual-migration stub and preserving original source`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: generateManualMigrationStubTs({
              sourcePath: file.relativePath,
              envImportPath,
              reasons: phpAnalysis.nonDeterministicReasons
            }),
            appliedBy: "deterministic",
            ruleIds: ["php:manual-migration-stub"],
            notes: phpAnalysis.nonDeterministicReasons,
            requiresManualReview: true
          });
          continue;
        }

        try {
          const compiledTs = await compilePhpAstToWorkersTs({
            sourceCode: file.content,
            sourcePath: file.relativePath,
            envImportPath
          });
          const bindingNotes: string[] = [];
          if (phpAnalysis.constructs.some((c) => c.kind === "pdo")) {
            bindingNotes.push(
              "Uses Cloudflare D1 binding 'DB' — provision D1 database ID in wrangler.jsonc before deploy"
            );
          }
          if (phpAnalysis.constructs.some((c) => c.kind === "session")) {
            bindingNotes.push(
              "Uses Cloudflare KV binding 'SESSION_KV' — provision KV namespace ID in wrangler.jsonc before deploy"
            );
          }
          if (
            phpAnalysis.constructs.some(
              (c) => c.kind === "file_upload" || c.kind === "r2_write"
            )
          ) {
            bindingNotes.push(
              "Uses Cloudflare R2 binding 'STORAGE' — create R2 bucket via wrangler before deploy"
            );
          }

          logs.push({
            timestamp: new Date().toISOString(),
            stage: "php-deterministic",
            level: "info",
            filePath: file.relativePath,
            message: `Converted ${file.relativePath} -> ${targetFile} via deterministic Tree-sitter PHP AST rules`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: compiledTs,
            appliedBy: "deterministic",
            ruleIds: [
              "php:ast-superglobals",
              "php:ast-headers-json",
              "php:ast-curl-fetch",
              "php:ast-bindings-d1-kv-r2",
              "php:ast-control-flow",
              "php:ast-embedded-html"
            ],
            notes: bindingNotes,
            requiresManualReview: false
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          logs.push({
            timestamp: new Date().toISOString(),
            stage: "php-deterministic",
            level: "warn",
            filePath: file.relativePath,
            message: `Deterministic PHP AST rule declined ${file.relativePath} (${reason}); preserving original source for manual review`
          });
          patches.push({
            targetFile,
            sourceFile: file.relativePath,
            operation: "create",
            content: generateManualMigrationStubTs({
              sourcePath: file.relativePath,
              envImportPath,
              reasons: [reason]
            }),
            appliedBy: "deterministic",
            ruleIds: ["php:manual-migration-stub"],
            notes: [reason],
            requiresManualReview: true
          });
        }
      }
    }

    return {
      patches,
      logs,
      unresolvedIssues: [],
      aiTasksAttempted: 0,
      aiTasksSucceeded: 0,
      aiTasksFallback: 0,
      aiUsage: []
    };
  }

  getRouteMetadata(
    project: ProjectContext,
    _plan: MigrationPlan,
    patches: FileTransformationPatch[]
  ): { routeHandlers: RegisteredRouteHandler[]; urlRewrites: UrlRewriteRule[] } {
    const routeHandlers: RegisteredRouteHandler[] = [];
    let idx = 0;

    for (const p of patches) {
      if (p.targetFile.startsWith("src/handlers/") && p.sourceFile?.endsWith(".php")) {
        idx += 1;
        const normalized = p.sourceFile.replace(/^public\//, "");
        const rawPhpPath = `/${normalized}`;
        let cleanPath = rawPhpPath.replace(/\.php$/i, "");
        if (cleanPath === "/index") cleanPath = "/";
        else if (cleanPath.endsWith("/index")) {
          cleanPath = cleanPath.slice(0, -"/index".length) || "/";
        }

        const fromRouterToTarget = path.posix
          .relative("src/router", p.targetFile)
          .replace(/\.ts$/, ".js");
        const importPath = fromRouterToTarget.startsWith(".")
          ? fromRouterToTarget
          : `./${fromRouterToTarget}`;

        routeHandlers.push({
          importIdentifier: `phpRoute_${idx}`,
          importPath,
          routes: [
            {
              method: "ANY",
              paths: [...new Set([cleanPath, rawPhpPath])]
            }
          ]
        });
      }
    }

    const urlRewrites: UrlRewriteRule[] = [];
    const htaccessFile = project.files.find(
      (f) => f.relativePath === ".htaccess" || f.relativePath === "public/.htaccess"
    );
    if (htaccessFile?.content) {
      urlRewrites.push(...parseHtaccessRewrites(htaccessFile.content));
    }

    return { routeHandlers, urlRewrites };
  }

  async validate(
    project: ProjectContext,
    generatedFiles?: Map<string, string>
  ): Promise<ValidationResult> {
    const plan = await this.plan(project);
    return validateGeneratedStaticBundle(plan, generatedFiles);
  }
}
