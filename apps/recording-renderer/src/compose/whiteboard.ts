import { join } from "node:path";
import { createCanvas, Image, Path2D, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { createRecordingWhiteboardCursor, loadRecordingWhiteboardFiles, recordingWhiteboardSceneAppState, type RecordingWhiteboardCursor } from "@q9labsai/chalk-react/headless";
import { EXCALIDRAW_FONTS } from "./excalidraw-fonts.js";
import type { FontRegistry } from "./fonts.js";
import type { DrawWhiteboard } from "./draw.js";
import type { Rect, SceneSpan, SceneTile } from "./scene.js";
import { appendSpan } from "./annotation-timeline.js";
import { between, createWhiteboardCamera, overlaps, union } from "./whiteboard-camera.js";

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

export interface WhiteboardRenderer {
  /** Decides what part of each whiteboard to show, so big boards are followed to where people write. */
  readonly follow: (spans: readonly SceneSpan[], fps: number, designScale: number) => Promise<readonly SceneSpan[]>;
  readonly draw: DrawWhiteboard;
}

type Excalidraw = typeof import("@excalidraw/excalidraw");
type ChalkWhiteboard = typeof import("@q9labsai/chalk-whiteboard");

type WireElement = ReturnType<RecordingWhiteboardCursor["at"]>["elements"][number];

interface BoardElement {
  readonly wire: WireElement;
  readonly drawable: ReturnType<ChalkWhiteboard["fromWireElement"]>;
  readonly bounds: Rect;
}

/** Part of a board drawn at `scale` pixels per unit, with its top left corner at (x, y) on the board. */
interface Sheet {
  readonly canvas: Canvas;
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

const SHEET_PADDING = 16;
/** One element can reach far past the view, such as a long arrow. */
const LARGEST_SHEET = 4_096;
const MOVE_MS = 500;

/** A board and its view, which is on its way from `from` since `movedAtFrame`. */
interface BoardMove {
  readonly view: Rect;
  readonly from: Rect;
  readonly movedAtFrame: number;
}

interface FollowedBoard extends BoardMove {
  readonly look: ReturnType<typeof createWhiteboardCamera>;
  readonly elements: ReadonlySet<WireElement>;
}

function viewAt({ from, view, movedAtFrame }: BoardMove, frame: number, moveFrames: number): Rect {
  return between(from, view, Math.min(1, (frame - movedAtFrame) / moveFrames));
}

function wiresOf(elements: readonly BoardElement[]): ReadonlySet<WireElement> {
  return new Set(elements.map(({ wire }) => wire));
}

/** Looks at what changed since. A view that moves starts from where it is on its way. */
function lookAgain(board: FollowedBoard, elements: readonly BoardElement[], atMs: number, frame: number, moveFrames: number): FollowedBoard {
  const changed = elements.filter(({ wire }) => !board.elements.has(wire));
  const view = board.look({ atMs, ...boundsOf("all", elements), ...boundsOf("changed", changed) });
  const next = { ...board, elements: wiresOf(elements) };
  return sameRect(board.view, view) ? next : { ...next, view, from: viewAt(board, frame, moveFrames), movedAtFrame: frame };
}

/** Gives every frame of a moving view its own span, and the rest of the span the view it comes to. */
function appendMoves(result: SceneSpan[], span: SceneSpan, move: BoardMove, moveFrames: number): void {
  const { view, from, movedAtFrame } = move;
  const settledAt = sameRect(from, view) ? span.startFrame : Math.max(span.startFrame, Math.min(span.endFrame, movedAtFrame + moveFrames));
  const sheet = { region: union(from, view), closest: Math.min(from.width, view.width) };
  for (let frame = span.startFrame; frame < settledAt; frame += 1) appendSpan(result, withBoard({ ...span, startFrame: frame, endFrame: frame + 1 }, { view: viewAt(move, frame, moveFrames), ...sheet }));
  if (settledAt < span.endFrame) appendSpan(result, withBoard({ ...span, startFrame: settledAt }, { view, region: view, closest: view.width }));
}

/**
 * Draws recorded whiteboard states with Excalidraw's own exportToCanvas, so
 * the Export keeps the hand-drawn look. Excalidraw expects a browser, so a
 * happy-dom window stands in and every canvas it creates is a Skia canvas.
 */
export function createWhiteboardRenderer(options: WhiteboardRendererOptions): WhiteboardRenderer {
  let modules: Promise<{ readonly excalidraw: Excalidraw; readonly whiteboard: ChalkWhiteboard }> | undefined;
  let current: { readonly assetId: string; readonly cursor: Promise<RecordingWhiteboardCursor> } | undefined;
  let sheet: { readonly key: string; readonly drawn: Promise<Sheet | undefined> } | undefined;
  const known = new WeakMap<WireElement, BoardElement>();

  async function load(): Promise<{ readonly excalidraw: Excalidraw; readonly whiteboard: ChalkWhiteboard }> {
    await installDom(options.fonts);
    for (const [folder, family] of EXCALIDRAW_FONTS) await options.fonts.registerSubsetFamily(family, join(options.fontsDirectory, folder));
    const [excalidraw, whiteboard] = await Promise.all([import("@excalidraw/excalidraw"), import("@q9labsai/chalk-whiteboard")]);
    return { excalidraw, whiteboard };
  }

  async function boardAt(stateAssetId: string, revision: number) {
    modules ??= load();
    const { excalidraw, whiteboard } = await modules;
    if (current?.assetId !== stateAssetId) current = { assetId: stateAssetId, cursor: options.loadAsset(stateAssetId).then((asset) => createRecordingWhiteboardCursor(JSON.parse(asset.bytes.toString("utf8")))) };
    const state = (await current.cursor).at(revision);
    const elements = state.elements.flatMap((wire): BoardElement[] => {
      if (wire.is_deleted) return [];
      let element = known.get(wire);
      if (element === undefined) {
        const drawable = whiteboard.fromWireElement(wire);
        const [left, top, right, bottom] = excalidraw.getCommonBounds([drawable]);
        element = { wire, drawable, bounds: { x: left, y: top, width: right - left, height: bottom - top } };
        known.set(wire, element);
      }
      return [element];
    });
    return { excalidraw, state, elements };
  }

  /** Draws every element that reaches into `region` on one canvas. */
  async function drawSheet(stateAssetId: string, revision: number, region: Rect, wantedScale: number): Promise<Sheet | undefined> {
    const { excalidraw, state, elements } = await boardAt(stateAssetId, revision);
    const inside = elements.filter(({ bounds }) => overlaps(bounds, region));
    if (inside.length === 0) return undefined;
    const files = await loadRecordingWhiteboardFiles(state, async ({ assetId }) => {
      const asset = await options.loadAsset(assetId);
      return { mimeType: asset.contentType, dataURL: `data:${asset.contentType};base64,${asset.bytes.toString("base64")}`, createdAtMs: 0 };
    });
    const [left, top] = excalidraw.getCommonBounds(inside.map(({ drawable }) => drawable));
    let scale = wantedScale;
    const canvas = await excalidraw.exportToCanvas({
      elements: inside.map(({ drawable }) => drawable),
      files,
      appState: { ...recordingWhiteboardSceneAppState(state, "#ffffff"), exportBackground: false, exportWithDarkMode: true },
      exportPadding: SHEET_PADDING,
      getDimensions: (width: number, height: number) => {
        scale = Math.min(wantedScale, LARGEST_SHEET / Math.max(1, width), LARGEST_SHEET / Math.max(1, height));
        return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
      },
    });
    if (!isSkiaCanvas(canvas)) throw new TypeError("whiteboard export did not produce a Skia canvas");
    return { canvas, scale, x: left - SHEET_PADDING, y: top - SHEET_PADDING };
  }

  return {
    async follow(spans, fps, designScale) {
      const result: SceneSpan[] = [];
      const moveFrames = Math.round((MOVE_MS * fps) / 1_000);
      let board: FollowedBoard | undefined;
      for (const span of spans) {
        const tile = whiteboardOf(span);
        if (tile === undefined) {
          board = undefined;
          appendSpan(result, span);
          continue;
        }
        const { elements } = await boardAt(tile.stateAssetId, tile.revision);
        const atMs = (span.startFrame * 1_000) / fps;
        if (board === undefined) {
          const look = createWhiteboardCamera(tile.rect.width / designScale, tile.rect.height / designScale);
          const view = look({ atMs, ...boundsOf("all", elements) });
          board = { look, view, from: view, movedAtFrame: span.startFrame, elements: wiresOf(elements) };
        } else board = lookAgain(board, elements, atMs, span.startFrame, moveFrames);
        appendMoves(result, span, board, moveFrames);
      }
      return result;
    },
    async draw(context, { stateAssetId, revision, board }, rect) {
      const { view, region, closest } = board;
      const key = JSON.stringify([stateAssetId, revision, region, closest, rect.width]);
      if (sheet?.key !== key) sheet = { key, drawn: drawSheet(stateAssetId, revision, region, rect.width / closest) };
      const drawn = await sheet.drawn;
      if (drawn === undefined) return;
      const scale = rect.width / view.width;
      const { canvas } = drawn;
      context.imageSmoothingQuality = "high";
      context.drawImage(canvas, rect.x + (drawn.x - view.x) * scale, rect.y + (drawn.y - view.y) * scale, (canvas.width / drawn.scale) * scale, (canvas.height / drawn.scale) * scale);
    },
  };
}

type WhiteboardTile = Extract<SceneTile, { readonly kind: "whiteboard" }>;

function whiteboardOf(span: SceneSpan): WhiteboardTile | undefined {
  return span.scene.tiles.find((tile): tile is WhiteboardTile => tile.kind === "whiteboard");
}

function withBoard(span: SceneSpan, board: NonNullable<WhiteboardTile["board"]>): SceneSpan {
  const tiles = span.scene.tiles.map((tile) => (tile.kind === "whiteboard" ? { ...tile, board } : tile));
  return { ...span, scene: { ...span.scene, tiles }, sceneKey: JSON.stringify([span.sceneKey, board]) };
}

function boundsOf<Key extends "all" | "changed">(key: Key, elements: readonly BoardElement[]): { readonly [Name in Key]?: Rect } {
  return elements.length === 0 ? {} : ({ [key]: elements.map(({ bounds }) => bounds).reduce(union) } as { readonly [Name in Key]?: Rect });
}

function sameRect(left: Rect, right: Rect): boolean {
  return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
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
      context = getContext(kind);
      expandFonts(context, fonts);
      return context;
    },
  });
  return canvas;
}

/** Gives every font the canvas is set to its fallback families, so that no letter goes missing. */
function expandFonts(context: SKRSContext2D, fonts: FontRegistry): void {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(context) as object, "font");
  if (descriptor?.set === undefined || descriptor.get === undefined) return;
  const { get, set } = descriptor;
  Object.defineProperty(context, "font", { configurable: true, get: () => get.call(context), set: (value: string) => set.call(context, fonts.expandFontFamilies(value)) });
}
