import postcss, { type AtRule, type Container, type Root } from "postcss";

/** Whether a selector could reach something in the page. States such as `:hover` count as reachable, and so does any selector the parser does not know. */
function couldMatch(page: Document, selector: string): boolean {
  try {
    return page.querySelector(selector.replaceAll(/(?<!\\)::?[a-z-]+(\([^()]*\))?/g, "") || "*") !== null;
  } catch {
    return true;
  }
}

/** The part of a stylesheet the frame needs to look finished on its own, so it need not wait for the whole sheet to download. */
export function frameCss(css: string, pages: readonly Document[]): string {
  const root = postcss.parse(css);
  root.walkComments((comment) => void comment.remove());
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/.test((rule.parent as AtRule).name)) return;
    rule.selectors = rule.selectors.filter((selector) => pages.some((page) => couldMatch(page, selector)));
    if (!rule.selector) rule.remove();
  });
  dropUnused(root, pages.map((page) => page.body.innerHTML).join(""));
  return root.toString();
}

/** Drops the variables, animations and typed properties that neither the styles nor the markup's own style attributes refer to, until none is left: a variable is often used only by another one. */
function dropUnused(root: Root, markup: string): void {
  for (let before = -1; before !== root.toString().length; ) {
    before = root.toString().length;
    const text = root.toString() + markup;
    const used = new Set(Array.from(text.matchAll(/var\(\s*(--[\w-]+)/g), ([, name]) => name));
    root.walkDecls(/^--/, (declaration) => {
      if (!used.has(declaration.prop)) declaration.remove();
    });
    root.walkAtRules("property", (rule) => {
      if (!used.has(rule.params)) rule.remove();
    });
    root.walkAtRules(/keyframes$/, (rule) => {
      if (!new RegExp(`animation(?:-name)?:[^;}]*\\b${rule.params}\\b`).test(text)) rule.remove();
    });
    root.walk((node) => {
      if ("nodes" in node && isEmpty(node as Container)) node.remove();
    });
  }
}

// `@layer base;` has no body and keeps the order of the layers, so it stays.
const isEmpty = (node: Container): boolean => node.nodes?.length === 0;
