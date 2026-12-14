/**
 * The window has no app CSS, so it borrows the call's computed token values, its color scheme and its font faces, then adds
 * the floating surface's own small sheet. Calling it again (after a theme change) replaces the tokens and keeps one sheet.
 */
export function styleWindow(view: Window, tokens: readonly string[], css = ""): void {
  const source = document.querySelector("[data-chalk]") ?? document.documentElement;
  const host = getComputedStyle(source);
  const root = view.document.documentElement;
  for (const token of tokens) root.style.setProperty(token, host.getPropertyValue(token));
  root.style.colorScheme = host.colorScheme;
  if (view.document.head.querySelector("style[data-chalk-pip]")) return;
  // The surface's own sheet can ship with its lazily loaded content instead; the font faces always come from here.
  const sheet = view.document.createElement("style");
  sheet.dataset.chalkPip = "";
  sheet.textContent = `${fontFaces()}\n${css}`;
  view.document.head.appendChild(sheet);
}

// Only the @font-face rules travel, so the window draws the call's typeface without the app's whole stylesheet.
function fontFaces(): string {
  const rules: string[] = [];
  for (const sheet of document.styleSheets) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      // A cross-origin sheet hides its rules; its fonts stay with the tab.
      continue;
    }
    // The window's document is about:blank, so a font URL relative to its stylesheet must be made absolute first.
    const base = sheet.href ?? document.baseURI;
    for (const rule of list) if (rule instanceof CSSFontFaceRule) rules.push(rule.cssText.replace(/url\((["']?)([^"')]+)\1\)/g, (_match, _quote, url: string) => `url("${new URL(url, base).href}")`));
  }
  return rules.join("\n");
}
