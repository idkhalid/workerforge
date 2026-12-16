import {
  analyzeJsOrTsSource,
  parseBabelAst,
  type JsAstAnalysis
} from "../javascript/index.js";

export function parseTypeScriptAst(code: string) {
  return parseBabelAst(code, true);
}

export function analyzeTypeScriptSource(
  code: string,
  filePath: string
): JsAstAnalysis {
  return analyzeJsOrTsSource(code, filePath, true);
}
