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
import type { RegisteredRouteHandler } from "@workerforge/target-workers";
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
    super(`Unsupported PHP AST construct '${nodeType}' at line ${line}: ${snippet.slice(0, 60)}`);
    this.name = "UnsupportedPhpAstConstructError";
  }
}

interface PhpCompileScope {
  declaredVars: Set<string>;
}

/**
 * Compiles a verified deterministic PHP file into a TypeScript Cloudflare Workers handler
 * by walking its Tree-sitter PHP AST. Throws UnsupportedPhpAstConstructError if any
 * unmapped construct is encountered so we never emit guessed business logic.
 */
export async function compilePhpAstToWorkersTs(params: {
  sourceCode: string;
  sourcePath: string;
  envImportPath: string;
}): Promise<string> {
  const tree = await parsePhpSyntaxTree(params.sourceCode);
  const root = tree.rootNode;
  if (root.hasError) {
    throw new UnsupportedPhpAstConstructError("syntax_error", 1, "Tree-sitter reported parse error");
  }

  const helperFunctions: string[] = [];
  const mainLines: string[] = [];
  const mainScope: PhpCompileScope = { declaredVars: new Set() };

  function compileStringNode(node: PhpSyntaxNode, scope: PhpCompileScope): string {
    if (node.type === "string") {
      // Single-quoted PHP string: strip outer quotes and unescape \' and \\
      const inner = node.text.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      return JSON.stringify(inner);
    }
    if (node.type === "encapsed_string") {
      const hasInterpolation = node.namedChildren.some(
        (c) => c.type !== "string_content" && c.type !== "escape_sequence"
      );
      if (!hasInterpolation) {
        const rawInner = node.text.slice(1, -1)
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\"/g, '"')
          .replace(/\\\$/g, "$")
          .replace(/\\\\/g, "\\");
        return JSON.stringify(rawInner);
      }
      const parts: string[] = [];
      for (const child of node.namedChildren) {
        if (child.type === "string_content" || child.type === "escape_sequence") {
          const escaped = child.text
            .replace(/\\/g, "\\\\")
            .replace(/`/g, "\\`")
            .replace(/\$\{/g, "\\${");
          parts.push(escaped);
        } else {
          parts.push(`\${String(${compileExpr(child, scope)})}`);
        }
      }
      return `\`${parts.join("")}\``;
    }
    return JSON.stringify(node.text);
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

      case "name":
        if (node.text.toLowerCase() === "true") return "true";
        if (node.text.toLowerCase() === "false") return "false";
        if (node.text.toLowerCase() === "null") return "null";
        return node.text;

      case "variable_name": {
        if (node.text === "$_GET") return "Object.fromEntries(queryParams.entries())";
        if (node.text === "$_POST") return "postParams";
        if (node.text === "$_SERVER") return "serverMeta";
        if (node.text.startsWith("$_")) {
          throw new UnsupportedPhpAstConstructError("superglobal", line, node.text);
        }
        return cleanPhpVarName(node.text);
      }

      case "subscript_expression": {
        const target = node.namedChildren[0];
        const index = node.namedChildren[1];
        if (!target || !index) {
          throw new UnsupportedPhpAstConstructError("subscript_expression", line, node.text);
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
          if (target.text.startsWith("$_")) {
            throw new UnsupportedPhpAstConstructError("superglobal_subscript", line, node.text);
          }
        }
        return `${compileExpr(target, scope)}[${compiledIdx}]`;
      }

      case "binary_expression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1];
        if (!leftNode || !rightNode) {
          throw new UnsupportedPhpAstConstructError("binary_expression", line, node.text);
        }
        // Extract operator token between leftNode and rightNode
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
          throw new UnsupportedPhpAstConstructError("unary_op_expression", line, node.text);
        }
        const op = params.sourceCode.slice(node.startIndex, operand.startIndex).trim();
        return `(${op}${compileExpr(operand, scope)})`;
      }

      case "conditional_expression": {
        const condNode = node.childForFieldName("condition") ?? node.namedChildren[0];
        const bodyNode = node.childForFieldName("body") ?? node.namedChildren[1];
        const altNode = node.childForFieldName("alternative") ?? node.namedChildren[2];
        if (!condNode || !altNode) {
          throw new UnsupportedPhpAstConstructError("conditional_expression", line, node.text);
        }
        const cond = compileExpr(condNode, scope);
        if (!bodyNode) {
          // PHP shorthand $a ?: $b
          return `(${cond} ? ${cond} : ${compileExpr(altNode, scope)})`;
        }
        return `(${cond} ? ${compileExpr(bodyNode, scope)} : ${compileExpr(altNode, scope)})`;
      }

      case "assignment_expression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1];
        if (!leftNode || !rightNode) {
          throw new UnsupportedPhpAstConstructError("assignment_expression", line, node.text);
        }
        const rhs = compileExpr(rightNode, scope);
        if (leftNode.type === "variable_name") {
          const varName = cleanPhpVarName(leftNode.text);
          if (!scope.declaredVars.has(varName)) {
            scope.declaredVars.add(varName);
          }
          return `(${varName} = ${rhs})`;
        }
        return `(${compileExpr(leftNode, scope)} = ${rhs})`;
      }

      case "augmented_assignment_expression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1];
        if (!leftNode || !rightNode) {
          throw new UnsupportedPhpAstConstructError("augmented_assignment", line, node.text);
        }
        const opRaw = params.sourceCode.slice(leftNode.endIndex, rightNode.startIndex).trim();
        const lhs = compileExpr(leftNode, scope);
        const rhs = compileExpr(rightNode, scope);
        if (opRaw === ".=") {
          return `(${lhs} = String(${lhs} ?? "") + String(${rhs} ?? ""))`;
        }
        return `(${lhs} ${opRaw} ${rhs})`;
      }

      case "update_expression": {
        return node.text.replace(/\$([A-Za-z0-9_]+)/g, (_m, v: string) => cleanPhpVarName(v));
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
        const compiledArgs = (argsNode?.namedChildren ?? []).map((a) =>
          compileExpr(a, scope)
        );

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
          case "json_encode":
            return `JSON.stringify(${compiledArgs[0] ?? "null"})`;
          case "json_decode":
            return `JSON.parse(String(${compiledArgs[0] ?? '"null"'}))`;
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
            return `String(${compiledArgs[0] ?? '""'}).trim()`;
          case "intval":
            return `(parseInt(String(${compiledArgs[0] ?? '"0"'}), 10) || 0)`;
          case "floatval":
            return `(parseFloat(String(${compiledArgs[0] ?? '"0"'})) || 0)`;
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
          case "in_array":
            return `Array.isArray(${compiledArgs[1] ?? "[]"}) && (${compiledArgs[1] ?? "[]"}).includes(${compiledArgs[0] ?? "undefined"})`;
          case "array_keys":
            return `Object.keys(${compiledArgs[0] ?? "{}"})`;
          case "array_values":
            return `Object.values(${compiledArgs[0] ?? "{}"})`;
          default: {
            // Only allow calls to functions defined in this PHP file
            const definedNames = new Set(
              root.namedChildren
                .filter((c) => c.type === "function_definition")
                .map((c) => c.childForFieldName("name")?.text)
                .filter(Boolean)
            );
            if (definedNames.has(fnName)) {
              return `${fnName}(${compiledArgs.join(", ")})`;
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
      case "php_tag":
      case "comment":
        return [];

      case "text_interpolation": {
        const out: string[] = [];
        for (const child of node.namedChildren) {
          if (child.type === "text" && child.text.length > 0) {
            out.push(`${indent}outputChunks.push(${JSON.stringify(child.text)});`);
          }
        }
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

      case "expression_statement": {
        const exprNode = node.namedChildren[0];
        if (!exprNode) return [];
        if (exprNode.type === "assignment_expression") {
          const leftNode = exprNode.childForFieldName("left") ?? exprNode.namedChildren[0];
          const rightNode = exprNode.childForFieldName("right") ?? exprNode.namedChildren[1];
          if (leftNode?.type === "variable_name" && rightNode) {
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
        // foreach ($items as $val) or foreach ($items as $key => $val)
        const collectionNode = node.namedChildren[0];
        const secondNode = node.namedChildren[1];
        const bodyNode = node.childForFieldName("body") ?? node.namedChildren[node.namedChildren.length - 1];
        if (!collectionNode || !secondNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError("foreach_statement", line, node.text);
        }
        const colExpr = compileExpr(collectionNode, scope);
        if (secondNode.type === "pair") {
          const kNode = secondNode.namedChildren[0];
          const vNode = secondNode.namedChildren[1];
          const kName = cleanPhpVarName(kNode?.text ?? "k");
          const vName = cleanPhpVarName(vNode?.text ?? "v");
          scope.declaredVars.add(kName);
          scope.declaredVars.add(vName);
          const out = [`${indent}for (const [${kName}, ${vName}] of Object.entries(${colExpr} ?? {})) {`];
          out.push(...compileStatement(bodyNode, scope, `${indent}  `));
          out.push(`${indent}}`);
          return out;
        }
        const vName = cleanPhpVarName(secondNode.text);
        scope.declaredVars.add(vName);
        const out = [`${indent}for (const ${vName} of Object.values(${colExpr} ?? [])) {`];
        out.push(...compileStatement(bodyNode, scope, `${indent}  `));
        out.push(`${indent}}`);
        return out;
      }

      case "while_statement": {
        const condNode = node.childForFieldName("condition") ?? node.namedChildren[0];
        const bodyNode = node.childForFieldName("body") ?? node.namedChildren[1];
        if (!condNode || !bodyNode) {
          throw new UnsupportedPhpAstConstructError("while_statement", line, node.text);
        }
        const out = [`${indent}while (${compileExpr(condNode, scope)}) {`];
        out.push(...compileStatement(bodyNode, scope, `${indent}  `));
        out.push(`${indent}}`);
        return out;
      }

      case "for_statement": {
        // Compile initialization, condition, update expressions safely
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
          throw new UnsupportedPhpAstConstructError("function_definition", line, node.text);
        }
        const fnScope: PhpCompileScope = { declaredVars: new Set() };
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
        const fnLines = [`function ${nameNode.text}(${fnParams.join(", ")}): any {`];
        fnLines.push(...compileStatement(bodyNode, fnScope, "  "));
        fnLines.push(`}`);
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
    `async function parsePostBody(request: Request): Promise<Record<string, any>> {`,
    `  if (request.method === "GET" || request.method === "HEAD") return {};`,
    `  const ct = (request.headers.get("content-type") ?? "").toLowerCase();`,
    `  try {`,
    `    if (ct.includes("application/json")) {`,
    `      const parsed = await request.json();`,
    `      return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : {};`,
    `    }`,
    `    if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {`,
    `      const fd = await request.formData();`,
    `      const out: Record<string, any> = {};`,
    `      fd.forEach((value, key) => {`,
    `        out[key] = typeof value === "string" ? value : value.name;`,
    `      });`,
    `      return out;`,
    `    }`,
    `  } catch {`,
    `    return {};`,
    `  }`,
    `  return {};`,
    `}`
  ];

  if (helperFunctions.length > 0) {
    lines.push(``, ...helperFunctions);
  }

  lines.push(
    ``,
    `export async function handle(`,
    `  request: Request,`,
    `  _env: Env,`,
    `  _ctx: ExecutionContext`,
    `): Promise<Response> {`,
    `  const url = new URL(request.url);`,
    `  const queryParams = url.searchParams;`,
    `  const postParams = await parsePostBody(request);`,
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
    ``,
    ...mainLines,
    ``,
    `  return new Response(outputChunks.join(""), {`,
    `    status: statusHolder.code,`,
    `    headers: responseHeaders`,
    `  });`,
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
    "$_GET -> URLSearchParams",
    "$_POST -> Request.formData() / Request.json()",
    "$_SERVER -> Request method, URL, and headers",
    "header() & http_response_code() -> Workers Response Headers & status",
    "json_encode() / json_decode() -> JSON.stringify() / JSON.parse()",
    "Pure PHP functions, conditionals, foreach/for/while loops, string concatenation, and embedded HTML"
  ];
  public readonly unsupportedFeatures = [
    "Direct PDO / mysqli / pg_* TCP database drivers without D1 or Hyperdrive refactoring",
    "File-backed $_SESSION without Cookie / KV / Durable Objects strategy",
    "Local disk writes (move_uploaded_file, file_put_contents) without Cloudflare R2",
    "OS command execution (exec, shell_exec, system)"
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
      issueCounts: { compatible: 0, requiresMigration: project.files.length, unsupported: 0 },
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
            message: `PHP file uses context-dependent constructs (${phpAnalysis.nonDeterministicReasons.join(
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
              "php:ast-control-flow",
              "php:ast-embedded-html"
            ],
            notes: [],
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
    _project: ProjectContext,
    _plan: MigrationPlan,
    patches: FileTransformationPatch[]
  ): { routeHandlers: RegisteredRouteHandler[] } {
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

    return { routeHandlers };
  }

  async validate(
    project: ProjectContext,
    generatedFiles?: Map<string, string>
  ): Promise<ValidationResult> {
    const plan = await this.plan(project);
    return validateGeneratedStaticBundle(plan, generatedFiles);
  }
}
