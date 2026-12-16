import { parse, serialize, type DefaultTreeAdapterTypes } from "parse5";

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;

export interface HtmlAssetRef {
  tag: string;
  attr: string;
  url: string;
  line?: number;
}

export interface HtmlFormRef {
  action: string;
  method: string;
  line?: number;
}

export interface HtmlAstAnalysis {
  filePath: string;
  title?: string;
  stylesheets: HtmlAssetRef[];
  scripts: HtmlAssetRef[];
  inlineScriptCount: number;
  mediaAssets: HtmlAssetRef[];
  links: HtmlAssetRef[];
  forms: HtmlFormRef[];
  phpTargetLinks: HtmlAssetRef[];
}

function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node && Array.isArray((node as HtmlElement).attrs);
}

function getAttr(el: HtmlElement, name: string): string | undefined {
  return el.attrs.find((a) => a.name.toLowerCase() === name)?.value;
}

function setAttr(el: HtmlElement, name: string, value: string): void {
  const existing = el.attrs.find((a) => a.name.toLowerCase() === name);
  if (existing) {
    existing.value = value;
  } else {
    el.attrs.push({ name, value });
  }
}

export function analyzeHtmlSource(
  htmlContent: string,
  filePath: string
): HtmlAstAnalysis {
  const doc = parse(htmlContent, { sourceCodeLocationInfo: true });
  const result: HtmlAstAnalysis = {
    filePath,
    stylesheets: [],
    scripts: [],
    inlineScriptCount: 0,
    mediaAssets: [],
    links: [],
    forms: [],
    phpTargetLinks: []
  };

  function walk(node: HtmlNode): void {
    if (isElement(node)) {
      const tag = node.tagName.toLowerCase();
      const line = node.sourceCodeLocation?.startLine;

      if (tag === "title") {
        const textChild = node.childNodes.find((c) => c.nodeName === "#text") as
          | DefaultTreeAdapterTypes.TextNode
          | undefined;
        if (textChild) {
          result.title = textChild.value.trim();
        }
      } else if (tag === "link") {
        const rel = (getAttr(node, "rel") ?? "").toLowerCase();
        const href = getAttr(node, "href");
        if (href && (rel.includes("stylesheet") || rel.includes("icon"))) {
          result.stylesheets.push({ tag, attr: "href", url: href, line });
        }
      } else if (tag === "script") {
        const src = getAttr(node, "src");
        if (src) {
          result.scripts.push({ tag, attr: "src", url: src, line });
        } else {
          result.inlineScriptCount += 1;
        }
      } else if (tag === "img" || tag === "source" || tag === "video" || tag === "audio") {
        const src = getAttr(node, "src");
        if (src) {
          result.mediaAssets.push({ tag, attr: "src", url: src, line });
        }
      } else if (tag === "a") {
        const href = getAttr(node, "href");
        if (href) {
          result.links.push({ tag, attr: "href", url: href, line });
          if (/\.php(?:$|\?|#)/i.test(href)) {
            result.phpTargetLinks.push({ tag, attr: "href", url: href, line });
          }
        }
      } else if (tag === "form") {
        const action = getAttr(node, "action") ?? "";
        const method = (getAttr(node, "method") ?? "GET").toUpperCase();
        result.forms.push({ action, method, line });
        if (/\.php(?:$|\?|#)/i.test(action)) {
          result.phpTargetLinks.push({ tag, attr: "action", url: action, line });
        }
      }

      for (const child of node.childNodes) {
        walk(child);
      }
    } else if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  }

  walk(doc);
  return result;
}

/**
 * Rewrites HTML asset/link attributes via parse5 AST traversal (no regex HTML mangling).
 */
export function rewriteHtmlUrls(
  htmlContent: string,
  rewriter: (info: { tag: string; attr: string; value: string }) => string
): string {
  const doc = parse(htmlContent);

  function walk(node: HtmlNode): void {
    if (isElement(node)) {
      const tag = node.tagName.toLowerCase();
      for (const attrName of ["href", "src", "action"]) {
        const val = getAttr(node, attrName);
        if (val !== undefined) {
          const next = rewriter({ tag, attr: attrName, value: val });
          if (next !== val) {
            setAttr(node, attrName, next);
          }
        }
      }
      for (const child of node.childNodes) {
        walk(child);
      }
    } else if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  }

  walk(doc);
  return serialize(doc);
}
