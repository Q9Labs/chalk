// fallow-ignore-file complexity -- drawing code is checked by rendering the fixture lesson (`pnpm run fixture`) and looking at its pictures, which the CRAP estimate cannot see.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GlobalFonts, loadImage, type Image } from "@napi-rs/canvas";
import { ANNOTATION_FONT_FAMILY } from "@q9labsai/chalk-screen-annotation";
import { createFontRegistry } from "./fonts.js";
import { createPainter, type Painter } from "./paint.js";
import { createWhiteboardRenderer, type WhiteboardRenderer } from "./whiteboard.js";
import type { ComposeOutput } from "./plan.js";
import { CJK_TEXT } from "./script-fonts.js";
import type { SceneSpan } from "./scene.js";
import type { VerifiedRenderInputs } from "../node/inputs.js";

/** Loads what a Recording's pictures are made of once, for every step that draws. */
export interface SceneArtist {
  readonly loadAsset: (assetId: string) => Promise<Image>;
  readonly whiteboard: WhiteboardRenderer;
  /** Draws every different scene once and returns each picture's path by scene key. */
  readonly paint: (spans: readonly SceneSpan[], workDirectory: string) => Promise<ReadonlyMap<string, string>>;
}

export async function createSceneArtist(inputs: VerifiedRenderInputs, output: ComposeOutput, fontsDirectory: string): Promise<SceneArtist> {
  const { annotation, live } = inputs;
  if ((annotation.length > 0 || live.pageInk.size > 0 || live.pointers.length > 0) && GlobalFonts.registerFromPath(join(fontsDirectory, "Figtree-SemiBold.ttf"), ANNOTATION_FONT_FAMILY) === null) {
    throw new Error("recording annotation font could not be registered");
  }
  const readsCjk = CJK_TEXT.test(JSON.stringify([inputs.timeline, live.cards]));
  const fonts = await createFontRegistry([join(fontsDirectory, "excalidraw", "Liberation"), join(fontsDirectory, "scripts"), ...(readsCjk ? [join(fontsDirectory, "cjk")] : [])]);
  const fontFamilies = await fonts.registerSubsetFamily("Figtree", join(fontsDirectory, "Figtree"));
  const faceFontFamilies = await fonts.registerSubsetFamily("Cascadia", join(fontsDirectory, "excalidraw", "Cascadia"));
  const images = new Map<string, Promise<Image>>();
  const assetPath = (assetId: string): string => {
    const asset = inputs.assets.get(assetId);
    if (asset === undefined) throw new TypeError(`recording asset ${assetId} is not verified`);
    return asset.path;
  };
  const loadAsset = (assetId: string): Promise<Image> => {
    let image = images.get(assetId);
    if (image === undefined) {
      image = readFile(assetPath(assetId)).then((bytes) => loadImage(bytes));
      images.set(assetId, image);
    }
    return image;
  };
  const whiteboard = createWhiteboardRenderer({
    fonts,
    fontsDirectory: join(fontsDirectory, "excalidraw"),
    loadAsset: async (assetId) => ({ bytes: await readFile(assetPath(assetId)), contentType: inputs.assets.get(assetId)!.contentType }),
  });
  const painters = Array.from({ length: PAINTERS }, () => createPainter({ width: output.width, height: output.height, fontFamilies, faceFontFamilies, loadAsset, drawWhiteboard: whiteboard.draw }));
  return { loadAsset, whiteboard, paint: (spans, workDirectory) => writeOverlayFiles(spans, workDirectory, painters) };
}

/** Node packs four pictures at a time, so a fifth canvas is being painted while four are packed. */
const PAINTERS = 5;

/** Scenes are painted one after another, and each picture is packed and written while the next one is painted. */
async function writeOverlayFiles(spans: readonly SceneSpan[], workDirectory: string, painters: readonly Painter[]): Promise<ReadonlyMap<string, string>> {
  const overlays = new Map<string, string>();
  const packing = painters.map(() => Promise.resolve());
  for (const span of spans) {
    if (overlays.has(span.sceneKey)) continue;
    const index = overlays.size;
    const path = join(workDirectory, `overlay-${index}.png`);
    overlays.set(span.sceneKey, path);
    const slot = index % painters.length;
    await packing[slot];
    const picture = await painters[slot]!.paint(span.scene);
    packing[slot] = picture().then((png) => writeFile(path, png, { mode: 0o600 }));
    // Awaited at this canvas's next turn or below; until then a failure must not count as unhandled.
    packing[slot].catch(() => undefined);
  }
  await Promise.all(packing);
  return overlays;
}
