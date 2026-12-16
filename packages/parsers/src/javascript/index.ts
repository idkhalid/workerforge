import { parse, type ParserPlugin } from "@babel/parser";
import _traverse, { type NodePath } from "@babel/traverse";
import _generate from "@babel/generator";
import * as t from "@babel/types";

// Handle CJS/ESM default interop cleanly across Node ESM and bundlers
type TraverseFn = typeof _traverse extends { default: infer D } ? D : typeof _traverse;
type GenerateFn = typeof _generate extends { default: infer D } ? D : typeof _generate;

const traverse = (
  typeof (_traverse as unknown as { default?: unknown }).default === "function"
    ? (_traverse as unknown as { default: TraverseFn }).default
    : (_traverse as unknown as TraverseFn)
) as TraverseFn;

const generate = (
  typeof (_generate as unknown as { default?: unknown }).default === "function"
    ? (_generate as unknown as { default: GenerateFn }).default
    : (_generate as unknown as GenerateFn)
) as GenerateFn;

export { t as babelTypes, traverse as traverseBabelAst, generate as generateFromBabelAst };

export interface JsImportEntry {
  source: string;
  kind: "esm" | "cjs";
  specifiers: string[];
  line: number;
  column: number;
}

export interface JsDetectedRoute {
  method: string;
  path: string;
  framework: "express" | "node-http";
  line: number;
}

export interface JsGlobalUsage {
  name: string;
  detail?: string;
  line: number;
  column: number;
}

export interface JsAstAnalysis {
  filePath: string;
  isTypeScript: boolean;
  syntaxValid: boolean;
  parseError?: string;
  moduleFormat: "esm" | "cjs" | "script";
  imports: JsImportEntry[];
  exports: string[];
  functions: string[];
  classes: string[];
  typeDeclarations: string[];
  globalsUsed: JsGlobalUsage[];
  envVarsReferenced: string[];
  detectedRoutes: JsDetectedRoute[];
  usesNodeHttpCreateServer: boolean;
  usesWorkersFetchExport: boolean;
}

export function parseBabelAst(code: string, isTypeScript = false): t.File {
  const plugins: ParserPlugin[] = ["jsx", "decorators-legacy", "dynamicImport"];
  if (isTypeScript) {
    plugins.unshift("typescript");
  }
  return parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    errorRecovery: false,
    plugins
  });
}

const EXPRESS_HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "delete",
  "patch",
  "options",
  "head",
  "all",
  "use"
]);

export function analyzeJsOrTsSource(
  code: string,
  filePath: string,
  isTypeScript = false
): JsAstAnalysis {
  const result: JsAstAnalysis = {
    filePath,
    isTypeScript,
    syntaxValid: true,
    moduleFormat: "script",
    imports: [],
    exports: [],
    functions: [],
    classes: [],
    typeDeclarations: [],
    globalsUsed: [],
    envVarsReferenced: [],
    detectedRoutes: [],
    usesNodeHttpCreateServer: false,
    usesWorkersFetchExport: false
  };

  let ast: t.File;
  try {
    ast = parseBabelAst(code, isTypeScript);
  } catch (err) {
    result.syntaxValid = false;
    result.parseError = err instanceof Error ? err.message : String(err);
    return result;
  }

  let hasEsm = false;
  let hasCjs = false;
  const envVars = new Set<string>();

  traverse(ast, {
    ImportDeclaration(path: NodePath<t.ImportDeclaration>) {
      hasEsm = true;
      const loc = path.node.loc?.start;
      result.imports.push({
        source: path.node.source.value,
        kind: "esm",
        specifiers: path.node.specifiers.map((s) => s.local.name),
        line: loc?.line ?? 1,
        column: loc?.column ?? 0
      });
    },

    ExportDefaultDeclaration(path: NodePath<t.ExportDefaultDeclaration>) {
      hasEsm = true;
      result.exports.push("default");
      const decl = path.node.declaration;
      if (t.isObjectExpression(decl)) {
        for (const prop of decl.properties) {
          if (
            (t.isObjectMethod(prop) || t.isObjectProperty(prop)) &&
            t.isIdentifier(prop.key) &&
            prop.key.name === "fetch"
          ) {
            result.usesWorkersFetchExport = true;
          }
        }
      }
    },

    ExportNamedDeclaration(path: NodePath<t.ExportNamedDeclaration>) {
      hasEsm = true;
      const decl = path.node.declaration;
      if (t.isFunctionDeclaration(decl) && decl.id) {
        result.exports.push(decl.id.name);
      } else if (t.isVariableDeclaration(decl)) {
        for (const d of decl.declarations) {
          if (t.isIdentifier(d.id)) {
            result.exports.push(d.id.name);
          }
        }
      }
      for (const spec of path.node.specifiers) {
        if (t.isExportSpecifier(spec) && t.isIdentifier(spec.exported)) {
          result.exports.push(spec.exported.name);
        }
      }
    },

    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (path.node.id) {
        result.functions.push(path.node.id.name);
      }
    },

    ClassDeclaration(path: NodePath<t.ClassDeclaration>) {
      if (path.node.id) {
        result.classes.push(path.node.id.name);
      }
    },

    TSInterfaceDeclaration(path: NodePath<t.TSInterfaceDeclaration>) {
      result.typeDeclarations.push(path.node.id.name);
    },

    TSTypeAliasDeclaration(path: NodePath<t.TSTypeAliasDeclaration>) {
      result.typeDeclarations.push(path.node.id.name);
    },

    CallExpression(path: NodePath<t.CallExpression>) {
      const { callee, arguments: args } = path.node;
      const loc = path.node.loc?.start;

      // CommonJS require('...')
      if (
        t.isIdentifier(callee, { name: "require" }) &&
        args.length >= 1 &&
        t.isStringLiteral(args[0])
      ) {
        hasCjs = true;
        const specifiers: string[] = [];
        if (t.isVariableDeclarator(path.parent)) {
          if (t.isIdentifier(path.parent.id)) {
            specifiers.push(path.parent.id.name);
          } else if (t.isObjectPattern(path.parent.id)) {
            for (const prop of path.parent.id.properties) {
              if (t.isObjectProperty(prop) && t.isIdentifier(prop.key)) {
                specifiers.push(prop.key.name);
              }
            }
          }
        }
        result.imports.push({
          source: args[0].value,
          kind: "cjs",
          specifiers,
          line: loc?.line ?? 1,
          column: loc?.column ?? 0
        });
      }

      // eval(...)
      if (t.isIdentifier(callee, { name: "eval" })) {
        result.globalsUsed.push({
          name: "eval",
          line: loc?.line ?? 1,
          column: loc?.column ?? 0
        });
      }

      // http.createServer(...)
      if (
        t.isMemberExpression(callee) &&
        t.isIdentifier(callee.property, { name: "createServer" }) &&
        t.isIdentifier(callee.object) &&
        (callee.object.name === "http" || callee.object.name === "https")
      ) {
        result.usesNodeHttpCreateServer = true;
      }

      // Express style app.get('/path', handler) / router.post('/path', handler)
      if (
        t.isMemberExpression(callee) &&
        t.isIdentifier(callee.property) &&
        EXPRESS_HTTP_METHODS.has(callee.property.name) &&
        t.isIdentifier(callee.object) &&
        ["app", "router", "server"].includes(callee.object.name) &&
        args.length >= 2 &&
        t.isStringLiteral(args[0])
      ) {
        result.detectedRoutes.push({
          method: callee.property.name.toUpperCase(),
          path: args[0].value,
          framework: "express",
          line: loc?.line ?? 1
        });
      }
    },

    NewExpression(path: NodePath<t.NewExpression>) {
      if (t.isIdentifier(path.node.callee, { name: "Function" })) {
        const loc = path.node.loc?.start;
        result.globalsUsed.push({
          name: "new Function",
          line: loc?.line ?? 1,
          column: loc?.column ?? 0
        });
      }
    },

    BinaryExpression(path: NodePath<t.BinaryExpression>) {
      // Detect Node http router branches like url.pathname === "/api/health" or req.url === "/"
      if (path.node.operator === "===" || path.node.operator === "==") {
        const left = path.node.left;
        const right = path.node.right;
        let matchedPath: string | null = null;
        if (
          t.isMemberExpression(left) &&
          t.isIdentifier(left.property) &&
          (left.property.name === "pathname" || left.property.name === "url") &&
          t.isStringLiteral(right) &&
          right.value.startsWith("/")
        ) {
          matchedPath = right.value;
        }
        if (matchedPath) {
          // Check enclosing IfStatement condition for req.method === "GET"
          let method = "ANY";
          if (
            t.isLogicalExpression(path.parent) &&
            t.isBinaryExpression(path.parent.left) &&
            t.isStringLiteral(path.parent.left.right)
          ) {
            method = path.parent.left.right.value.toUpperCase();
          }
          result.detectedRoutes.push({
            method,
            path: matchedPath,
            framework: "node-http",
            line: path.node.loc?.start.line ?? 1
          });
        }
      }
    },

    MemberExpression(path: NodePath<t.MemberExpression>) {
      const loc = path.node.loc?.start;
      // module.exports / exports.x
      if (
        t.isIdentifier(path.node.object, { name: "module" }) &&
        t.isIdentifier(path.node.property, { name: "exports" })
      ) {
        hasCjs = true;
        if (!result.exports.includes("module.exports")) {
          result.exports.push("module.exports");
        }
      }

      // process.env.VAR_NAME
      if (
        t.isMemberExpression(path.node.object) &&
        t.isIdentifier(path.node.object.object, { name: "process" }) &&
        t.isIdentifier(path.node.object.property, { name: "env" }) &&
        t.isIdentifier(path.node.property)
      ) {
        const varName = path.node.property.name;
        envVars.add(varName);
        result.globalsUsed.push({
          name: "process.env",
          detail: varName,
          line: loc?.line ?? 1,
          column: loc?.column ?? 0
        });
      }

      // window / document / localStorage
      if (
        t.isIdentifier(path.node.object) &&
        ["window", "document", "localStorage", "sessionStorage"].includes(
          path.node.object.name
        )
      ) {
        result.globalsUsed.push({
          name: path.node.object.name,
          line: loc?.line ?? 1,
          column: loc?.column ?? 0
        });
      }
    },

    Identifier(path: NodePath<t.Identifier>) {
      if (
        (path.node.name === "__dirname" ||
          path.node.name === "__filename" ||
          path.node.name === "Buffer") &&
        path.isReferencedIdentifier() &&
        !path.scope.hasBinding(path.node.name)
      ) {
        const loc = path.node.loc?.start;
        result.globalsUsed.push({
          name: path.node.name,
          line: loc?.line ?? 1,
          column: loc?.column ?? 0
        });
      }
    }
  });

  result.envVarsReferenced = [...envVars].sort();
  if (hasEsm) result.moduleFormat = "esm";
  else if (hasCjs) result.moduleFormat = "cjs";

  return result;
}
