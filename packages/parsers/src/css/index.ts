import postcss from "postcss";

export interface CssUrlReference {
  url: string;
  property: string;
  line?: number;
}

export interface CssAstAnalysis {
  filePath: string;
  syntaxValid: boolean;
  parseError?: string;
  imports: string[];
  urlReferences: CssUrlReference[];
  customProperties: string[];
}

const URL_EXTRACT_REGEX = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

export function analyzeCssSource(
  cssContent: string,
  filePath: string
): CssAstAnalysis {
  const result: CssAstAnalysis = {
    filePath,
    syntaxValid: true,
    imports: [],
    urlReferences: [],
    customProperties: []
  };

  let root: postcss.Root;
  try {
    root = postcss.parse(cssContent, { from: filePath });
  } catch (err) {
    result.syntaxValid = false;
    result.parseError = err instanceof Error ? err.message : String(err);
    return result;
  }

  root.walkAtRules("import", (atRule) => {
    const cleaned = atRule.params.replace(/^url\(\s*|\s*\)$|['"]/g, "").trim();
    if (cleaned) {
      result.imports.push(cleaned);
    }
  });

  root.walkDecls((decl) => {
    if (decl.prop.startsWith("--")) {
      result.customProperties.push(decl.prop);
    }
    let match: RegExpExecArray | null;
    URL_EXTRACT_REGEX.lastIndex = 0;
    while ((match = URL_EXTRACT_REGEX.exec(decl.value)) !== null) {
      const targetUrl = match[2]?.trim();
      if (targetUrl && !targetUrl.startsWith("data:")) {
        result.urlReferences.push({
          url: targetUrl,
          property: decl.prop,
          line: decl.source?.start?.line
        });
      }
    }
  });

  return result;
}

export function rewriteCssAssetUrls(
  cssContent: string,
  filePath: string,
  rewriter: (url: string) => string
): string {
  const root = postcss.parse(cssContent, { from: filePath });
  root.walkDecls((decl) => {
    if (!decl.value.includes("url(")) return;
    decl.value = decl.value.replace(
      /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi,
      (full, quote: string, rawUrl: string) => {
        const trimmed = rawUrl.trim();
        if (trimmed.startsWith("data:") || /^(?:https?:)?\/\//i.test(trimmed)) {
          return full;
        }
        const updated = rewriter(trimmed);
        const q = quote || '"';
        return `url(${q}${updated}${q})`;
      }
    );
  });
  return root.toResult().css;
}
