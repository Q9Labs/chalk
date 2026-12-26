import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { build, type Plugin } from "vite";
import { ENTRANCE_STACKED_QUERY, ENTRANCE_TEMPLATE_IDS } from "../src/entrance-boot/entrance-frame";
import { sourceAliases } from "../vite.aliases";
import { frameCss } from "./frame-css";

const web = resolve(import.meta.dirname, "..");
const RENDER_TIMEOUT_MS = 10_000;
const STYLESHEET = /<link rel="stylesheet"[^>]*>/g;

type EntranceBoot = { readonly head: string; readonly body: string };
type RenderedFrame = { readonly html: string; readonly css: string };

/**
 * The HTML that puts the entrance on screen before the app loads: the session question for the head, the frame and the
 * script that draws it for the body. `siteCss` is the site's stylesheet, of which the frame carries the part it uses.
 */
export async function buildEntranceBoot(siteCss: string): Promise<EntranceBoot> {
  return { head: await inlineScript("early-session"), body: `${await renderTemplates(siteCss)}${await inlineScript("draw-frame")}` };
}

/**
 * Adds the entrance to a built page. The scripts and templates remove themselves, so React meets the page it expects.
 * The stylesheets move below the frame: in the head they hold back every paint, here only what follows them, and the
 * app's own script follows them.
 */
export function addEntranceBoot(html: string, boot: EntranceBoot): string {
  const stylesheets = html.match(STYLESHEET) ?? [];
  if (!stylesheets.length || !html.includes("<head>") || !html.includes("<body>")) throw new Error("The built page has no plain <head>, <body> and stylesheet to put the entrance between");
  return html
    .replaceAll(STYLESHEET, (link) => link.replace('rel="stylesheet"', 'rel="preload" as="style"').replace(/ data-precedence="[^"]*"/, ""))
    .replace("<head>", () => `<head>${boot.head}`)
    .replace("<body>", () => `<body>${boot.body}${stylesheets.join("")}`);
}

async function inlineScript(name: string): Promise<string> {
  const code = await bundle(`src/entrance-boot/${name}.ts`, { moduleSideEffects: false });
  return `<script>${code.replaceAll("</script", "<\\/script")}</script>`;
}

/** What the app loads later (the call, the Board) stays out of these bundles: none of it belongs to the first screen. */
const leaveOutLaterCode: Plugin = { name: "leave-out-later-code", resolveDynamicImport: (specifier) => ({ id: String(specifier), external: true }) };

/** One self-contained script, built from the app's own source. */
async function bundle(entry: string, treeshake = {}): Promise<string> {
  const result = await build({
    configFile: false,
    root: web,
    logLevel: "error",
    publicDir: false,
    define: { "process.env.NODE_ENV": '"production"' },
    resolve: { alias: sourceAliases, dedupe: ["react", "react-dom"] },
    plugins: [leaveOutLaterCode],
    build: {
      write: false,
      lib: { entry: resolve(web, entry), formats: ["iife"], name: "chalkEntrance", fileName: "entrance" },
      rolldownOptions: { treeshake: { manualPureFunctions: ["Schema"], ...treeshake } },
    },
  });
  const [output] = [result].flat();
  const chunk = output && "output" in output ? output.output[0] : undefined;
  if (chunk?.type !== "chunk") throw new Error(`Nothing was built for ${entry}`);
  return chunk.code.trim();
}

/** The entrance once for each layout. */
async function renderTemplates(siteCss: string): Promise<string> {
  const code = await bundle("src/entrance-boot/render-frame.tsx");
  const templates = Object.entries(ENTRANCE_TEMPLATE_IDS).map(async ([layout, id]) => {
    const { html, css } = await renderFrame(code, layout === "stacked");
    const pages = ["dark", "light"].map((theme) => pageWith(html, theme));
    return `<template id="${id}"><style>${frameCss(siteCss + css, pages)}</style>${html}</template>`;
  });
  return (await Promise.all(templates)).join("");
}

/** The document a frame ends up in, with what the head's theme script writes on it. */
function pageWith(html: string, theme: string): Document {
  const themed = html.replaceAll('data-chalk-theme="dark"', `data-chalk-theme="${theme}"`);
  return new JSDOM(`<!doctype html><html lang="en" class="${theme}" data-chalk-theme="${theme}" data-call-boot="${theme}"><body>${themed}</body></html>`).window.document;
}

/** Renders in a stand-in browser that can choose a speaker: `draw-frame.ts` takes that row out where the real one cannot. */
async function renderFrame(code: string, stacked: boolean): Promise<RenderedFrame> {
  const { window } = new JSDOM('<!doctype html><div id="frame"></div>', { url: "https://chalk.invalid/space/", runScripts: "outside-only" });
  try {
    const rendered = new Promise<RenderedFrame>((done, fail) => {
      Object.assign(window, { frameRendered: done, scrollTo: () => undefined });
      setTimeout(() => fail(new Error("The entrance did not render")), RENDER_TIMEOUT_MS).unref();
    });
    const matchMedia = (query: string) => Object.assign(new window.EventTarget(), { matches: stacked && query === ENTRANCE_STACKED_QUERY, media: query });
    Object.assign(window, { matchMedia });
    Object.assign(window.HTMLMediaElement.prototype, { setSinkId: () => Promise.resolve() });
    window.eval(code);
    return await rendered;
  } finally {
    window.close();
  }
}
