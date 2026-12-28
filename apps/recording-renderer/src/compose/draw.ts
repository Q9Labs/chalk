import { createCanvas, Path2D, type Canvas, type Image, type SKRSContext2D } from "@napi-rs/canvas";
import { DARK_CHALK_THEME_TOKENS } from "@q9labsai/chalk-react/headless";
import type { Rect } from "./scene.js";

/** The dark call's own colors: a Recording belongs to the room it was made in, whatever theme the viewer uses. */
export const COLORS = DARK_CHALK_THEME_TOKENS;
export const TILE_RADIUS = 12;

export type IconNode = readonly (readonly [string, Readonly<Record<string, string | number>>])[];

export interface PaintKitOptions {
  readonly width: number;
  readonly height: number;
  /** CSS family list for interface text, from registerSubsetFamily. */
  readonly fontFamilies: string;
  /** CSS family list for the letter in a generated face. */
  readonly faceFontFamilies: string;
  readonly loadAsset: (assetId: string) => Promise<Image>;
  readonly renderWhiteboard: (stateAssetId: string, rect: Rect, revision?: number) => Promise<Canvas>;
}

/** Everything a paint function needs: the canvas context, the 1280-pixel design scale, and the asset loaders. */
export interface PaintKit {
  readonly canvas: Canvas;
  readonly context: SKRSContext2D;
  readonly width: number;
  readonly height: number;
  readonly loadAsset: PaintKitOptions["loadAsset"];
  readonly renderWhiteboard: PaintKitOptions["renderWhiteboard"];
  /** Design pixels to canvas pixels. */
  readonly px: (value: number) => number;
  readonly font: (weight: number, size: number) => string;
  readonly faceFontFamilies: string;
}

export function createPaintKit(options: PaintKitOptions): PaintKit {
  const scale = options.width / 1280;
  const canvas = createCanvas(options.width, options.height);
  return {
    canvas,
    context: canvas.getContext("2d"),
    width: options.width,
    height: options.height,
    loadAsset: options.loadAsset,
    renderWhiteboard: options.renderWhiteboard,
    px: (value) => value * scale,
    font: (weight, size) => `${weight} ${Math.round(size * scale)}px ${options.fontFamilies}`,
    faceFontFamilies: options.faceFontFamilies,
  };
}

export function roundedPath(context: SKRSContext2D, rect: Rect, radius: number): void {
  context.beginPath();
  context.roundRect(rect.x, rect.y, rect.width, rect.height, Math.max(0, Math.min(radius, rect.width / 2, rect.height / 2)));
}

export function inset(rect: Rect, amount: number): Rect {
  return { x: rect.x + amount, y: rect.y + amount, width: Math.max(0, rect.width - amount * 2), height: Math.max(0, rect.height - amount * 2) };
}

export function strokeTile(kit: PaintKit, rect: Rect, color: string, width: number): void {
  kit.context.strokeStyle = color;
  kit.context.lineWidth = width;
  roundedPath(kit.context, inset(rect, width / 2), kit.px(TILE_RADIUS) - width / 2);
  kit.context.stroke();
}

/** Scales the image to fit inside `rect` and centers it. */
export function drawContained(context: SKRSContext2D, image: Image | Canvas, rect: Rect): void {
  drawScaled(context, image, rect, Math.min(rect.width / image.width, rect.height / image.height));
}

/** Scales the image to cover `rect` and centers it; the context clip trims the overflow. */
export function drawCovered(context: SKRSContext2D, image: Image, rect: Rect): void {
  drawScaled(context, image, rect, Math.max(rect.width / image.width, rect.height / image.height));
}

function drawScaled(context: SKRSContext2D, image: Image | Canvas, rect: Rect, ratio: number): void {
  const width = image.width * ratio;
  const height = image.height * ratio;
  context.drawImage(image, rect.x + (rect.width - width) / 2, rect.y + (rect.height - height) / 2, width, height);
}

export function ellipsize(context: SKRSContext2D, text: string, maxWidth: number): string {
  if (context.measureText(text).width <= maxWidth) return text;
  const characters = [...text];
  while (characters.length > 1 && context.measureText(`${characters.join("")}…`).width > maxWidth) characters.pop();
  return `${characters.join("")}…`;
}

export function drawIcon(kit: PaintKit, icon: IconNode, x: number, y: number, size: number, color: string): void {
  const { context } = kit;
  context.save();
  context.translate(x, y);
  context.scale(size / 24, size / 24);
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const [tag, attributes] of icon) {
    if (tag === "path" && typeof attributes.d === "string") paintIconPath(context, attributes.d, attributes);
  }
  context.restore();
}

function paintIconPath(context: SKRSContext2D, d: string, attributes: IconNode[number][1]): void {
  const path = new Path2D(d);
  if (attributes.fill === "currentColor") context.fill(path);
  if (attributes.stroke === "currentColor") {
    context.lineWidth = Number(attributes.strokeWidth ?? 1.5) * 1.2;
    context.stroke(path);
  }
}
