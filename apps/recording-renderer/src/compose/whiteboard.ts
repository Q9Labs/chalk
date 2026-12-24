import { join } from "node:path";
import { createCanvas, Image, Path2D, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { createRecordingWhiteboardCursor, loadRecordingWhiteboardFiles, recordingWhiteboardSceneAppState, type RecordingWhiteboardCursor } from "@q9labsai/chalk-react/headless";
import { EXCALIDRAW_FONTS } from "./excalidraw-fonts.js";
import type { FontRegistry } from "./fonts.js";
import type { Rect } from "./scene.js";

export interface WhiteboardAsset {
  readonly bytes: Buffer;
  readonly contentType: string;
}

export interface WhiteboardRendererOptions {
  /** Directory holding Excalidraw's font folders (Excalifont, Virgil, ...). */
  readonly fontsDirectory: string;
  readonly fonts: FontRegistry;
  readonly loadAsset: (assetId: string) => Promise<WhiteboardAsset>;
}

export type WhiteboardRenderer = (stateAssetId: string, colorScheme: "light" | "dark", rect: Rect, revision?: number) => Promise<Canvas>;

type Excalidraw = typeof import("@excalidraw/excalidraw");
type ChalkWhiteboard = typeof import("@q9labsai/chalk-whiteboard");

/**
 * Draws recorded whiteboard states with Excalidraw's own exportToCanvas, so
 * the Export keeps the hand-drawn look. Excalidraw expects a browser, so a
 * happy-dom window stands in and every canvas it creates is a Skia canvas.
 */
export function createWhiteboardRenderer(options: WhiteboardRendererOptions): WhiteboardRenderer {
  let modules: Promise<{ readonly excalidraw: Excalidraw; readonly whiteboard: ChalkWhiteboard }> | undefined;
  let current: { readonly assetId: string; readonly cursor: Promise<RecordingWhiteboardCursor> } | undefined;
  let rendered: { readonly key: string; readonly canvas: Promise<Canvas> } | undefined;

  async function load(): Promise<{ readonly excalidraw: Excalidraw; readonly whiteboard: ChalkWhiteboard }> {
    await installDom(options.fonts);
    for (const [folder, family] of EXCALIDRAW_FONTS) await options.fonts.registerSubsetFamily(family, join(options.fontsDirectory, folder));
    const [excalidraw, whiteboard] = await Promise.all([import("@excalidraw/excalidraw"), import("@q9labsai/chalk-whiteboard")]);
    return { excalidraw, whiteboard };
  }

  async function render(stateAssetId: string, colorScheme: "light" | "dark", rect: Rect, revision: number): Promise<Canvas> {
    modules ??= load();
    const { excalidraw, whiteboard } = await modules;
    if (current?.assetId !== stateAssetId) current = { assetId: stateAssetId, cursor: options.loadAsset(stateAssetId).then((asset) => createRecordingWhiteboardCursor(JSON.parse(asset.bytes.toString("utf8")))) };
    const state = (await current.cursor).at(revision);
    const files = await loadRecordingWhiteboardFiles(state, async ({ assetId }) => {
      const asset = await options.loadAsset(assetId);
      return { mimeType: asset.contentType, dataURL: `data:${asset.contentType};base64,${asset.bytes.toString("base64")}`, createdAtMs: 0 };
    });
    const elements = state.elements.map(whiteboard.fromWireElement).filter((element) => !element.isDeleted);
    const canvas = await excalidraw.exportToCanvas({
      elements,
      files,
      appState: { ...recordingWhiteboardSceneAppState(state, "#ffffff"), exportBackground: false, exportWithDarkMode: colorScheme === "dark" },
      exportPadding: 16,
      getDimensions: (width: number, height: number) => {
        const scale = Math.min(rect.width / Math.max(1, width), rect.height / Math.max(1, height));
        return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
      },
    });
    if (!isSkiaCanvas(canvas)) throw new TypeError("whiteboard export did not produce a Skia canvas");
    return canvas;
  }

  return async (stateAssetId, colorScheme, rect, revision = 0) => {
    const key = `${stateAssetId}:${revision}:${colorScheme}:${rect.width}x${rect.height}`;
    if (rendered?.key !== key) rendered = { key, canvas: render(stateAssetId, colorScheme, rect, revision) };
    return await rendered.canvas;
  };
}

function isSkiaCanvas(value: unknown): value is Canvas {
  return value instanceof Object && "encode" in value && "getContext" in value;
}

let domInstalled: Promise<void> | undefined;

function installDom(fonts: FontRegistry): Promise<void> {
  domInstalled ??= (async () => {
    const { Window } = await import("happy-dom");
    const window = new Window({ url: "http://localhost/" });
    const document = window.document;
    const createElement = document.createElement.bind(document);
    Object.defineProperty(document, "createElement", {
      configurable: true,
      value: (tagName: string, elementOptions?: ElementCreationOptions) => (tagName.toLowerCase() === "canvas" ? skiaCanvasElement(fonts) : createElement(tagName, elementOptions)),
    });
    Object.defineProperty(document, "fonts", { configurable: true, value: { add() {}, delete() {}, has: () => true, check: () => true, load: async () => [], ready: Promise.resolve(), forEach() {}, [Symbol.iterator]: function* () {} } });
    const globals: readonly (readonly [string, unknown])[] = Object.entries({
      window,
      document,
      location: window.location,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      DOMParser: window.DOMParser,
      XMLSerializer: window.XMLSerializer,
      SVGElement: window.SVGElement,
      getComputedStyle: window.getComputedStyle.bind(window),
      requestAnimationFrame: window.requestAnimationFrame.bind(window),
      cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
      matchMedia: window.matchMedia.bind(window),
      devicePixelRatio: 1,
      FontFace: StubFontFace,
      Image,
      Path2D,
    });
    // Node's own `navigator` stays.
    for (const [key, value] of globals) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    Object.defineProperty(window, "FontFace", { configurable: true, value: StubFontFace });
    Object.defineProperty(window, "Image", { configurable: true, value: Image });
    Object.defineProperty(window, "Path2D", { configurable: true, value: Path2D });
    Object.defineProperty(window, "EXCALIDRAW_ASSET_PATH", { configurable: true, value: "/" });
  })();
  return domInstalled;
}

class StubFontFace {
  readonly status = "loaded";
  constructor(
    readonly family: string,
    readonly source: unknown,
  ) {}
  async load(): Promise<this> {
    return this;
  }
}

/** Makes the context's `font` setter expand the board's font families. */
function expandFonts(context: SKRSContext2D, fonts: FontRegistry): void {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(context) as object, "font");
  if (descriptor?.set === undefined || descriptor.get === undefined) return;
  const { get, set } = descriptor;
  Object.defineProperty(context, "font", {
    configurable: true,
    get: () => get.call(context),
    set: (value: string) => {
      set.call(context, fonts.expandFontFamilies(value));
    },
  });
}

/** A Skia canvas that answers the DOM calls Excalidraw makes on the canvases it creates. */
function skiaCanvasElement(fonts: FontRegistry): Canvas {
  const canvas = createCanvas(300, 150);
  const getContext = canvas.getContext.bind(canvas);
  let context: SKRSContext2D | undefined;
  Object.assign(canvas, {
    style: {},
    dataset: {},
    classList: { add() {}, remove() {} },
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    removeEventListener() {},
    getContext: (kind: "2d") => {
      if (context !== undefined) return context;
      const created = getContext(kind);
      expandFonts(created, fonts);
      context = created;
      return created;
    },
  });
  return canvas;
}
