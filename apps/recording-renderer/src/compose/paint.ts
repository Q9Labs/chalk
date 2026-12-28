// fallow-ignore-file complexity -- drawing code is checked by rendering the fixture lesson (`pnpm run fixture`) and looking at its pictures, which the CRAP estimate cannot see.
import { COLORS, createPaintKit, drawContained, ellipsize, fillReadingText, roundedPath, wrapText, type PaintKit, type PaintKitOptions } from "./draw.js";
import { paintCard } from "./paint-card.js";
import { clearVideo, paintTile } from "./paint-tiles.js";
import { paintFace } from "./paint-face.js";
import type { Scene, SceneTile, SceneTitle } from "./scene.js";

const MAX_REACTIONS = 4;

export type PainterOptions = PaintKitOptions;

export interface Painter {
  /** Paints the scene's UI layer. The result packs it as a PNG, transparent where video goes, and must finish before the next paint. */
  readonly paint: (scene: Scene) => Promise<() => Promise<Buffer>>;
}

export function createPainter(options: PainterOptions): Painter {
  const kit = createPaintKit(options);
  return {
    async paint(scene) {
      const { context, width, height } = kit;
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = COLORS.stage;
      context.fillRect(0, 0, width, height);
      if (scene.title !== undefined) await paintTitle(kit, scene.title);
      for (const tile of scene.tiles) await paintTile(kit, tile);
      const [main] = scene.tiles;
      if (scene.card !== undefined) paintCard(kit, scene.card);
      if (main !== undefined) paintReactions(kit, scene, main, paintMessages(kit, scene, main));
      return () => kit.canvas.encode("png");
    },
  };
}

async function paintTitle(kit: PaintKit, title: SceneTitle): Promise<void> {
  const { context, px, font, width, height } = kit;
  await paintTitleFaces(kit, title);
  const centerX = width / 2;
  const nameY = height / 2 + px(24);
  if (title.faces.length === 0 && title.logoAssetId !== undefined) {
    const size = px(72);
    drawContained(context, await kit.loadAsset(title.logoAssetId), { x: centerX - size / 2, y: height / 2 - px(112), width: size, height: size });
  }
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = COLORS.textStrong;
  context.font = font(600, 56);
  context.letterSpacing = `${px(-1.4)}px`;
  context.fillText(ellipsize(context, title.name, width - px(160)), centerX, nameY);
  context.letterSpacing = "0px";
  if (title.detail === undefined) return;
  context.fillStyle = COLORS.mutedText;
  context.font = font(500, 20);
  context.fillText(title.detail, centerX, nameY + px(58));
}

async function paintTitleFaces(kit: PaintKit, { faces }: SceneTitle): Promise<void> {
  for (const { rect, participant, video } of faces) {
    if (video === undefined) await paintFace(kit, participant, rect);
    else clearVideo(kit, rect, rect.width / 2);
  }
}

// token-ratchet-ignore: canvas pixels on the 1280-wide picture, where CSS spacing tokens do not exist.
const MESSAGE = { inset: 16, side: 16, end: 10, line: 25, radius: 14, gap: 8, size: 18, lines: 3, widest: 560 } as const;

/** Chat over the big area's bottom left corner, clear of the name in it. Returns the height left above it. */
function paintMessages({ context, px, font }: PaintKit, { messages }: Scene, main: SceneTile): number {
  let y = main.rect.y + main.rect.height - px(MESSAGE.inset) - (main.kind === "participant" ? px(56) : 0);
  const widest = Math.min(px(MESSAGE.widest), main.rect.width - px(MESSAGE.inset * 2)) - px(MESSAGE.side * 2);
  const x = main.rect.x + px(MESSAGE.inset);
  context.textBaseline = "middle";
  for (const { name, text, leaving } of messages.toReversed()) {
    context.font = font(600, MESSAGE.size);
    const from = ellipsize(context, name, widest * 0.4);
    const indent = context.measureText(from).width + px(10);
    context.font = font(400, MESSAGE.size);
    const lines = wrapText(context, text, widest, MESSAGE.lines, indent);
    const width = Math.max(...lines.map((line, index) => context.measureText(line).width + (index === 0 ? indent : 0)));
    const height = lines.length * px(MESSAGE.line) + px(MESSAGE.end * 2);
    y -= height;
    context.globalAlpha = leaving ? 0.55 : 1;
    context.fillStyle = COLORS.overlayStrong;
    roundedPath(context, { x, y, width: width + px(MESSAGE.side * 2), height }, px(MESSAGE.radius));
    context.fill();
    context.fillStyle = COLORS.onOverlay;
    for (const [index, line] of lines.entries()) fillReadingText(context, line, x + px(MESSAGE.side) + (index === 0 ? indent : 0), y + px(MESSAGE.end) + px(MESSAGE.line) * (index + 0.5));
    context.font = font(600, MESSAGE.size);
    fillReadingText(context, from, x + px(MESSAGE.side), y + px(MESSAGE.end) + px(MESSAGE.line) / 2);
    context.globalAlpha = 1;
    y -= px(MESSAGE.gap);
  }
  return y;
}

/** Reactions stack upwards from `bottom`. */
function paintReactions(kit: PaintKit, scene: Scene, main: SceneTile, bottom: number): void {
  const { context, px, font } = kit;
  let y = bottom;
  context.textBaseline = "middle";
  context.textAlign = "left";
  for (const reaction of scene.reactions.slice(-MAX_REACTIONS).toReversed()) {
    context.font = font(500, 13);
    const name = ellipsize(context, reaction.displayName, px(160));
    const nameWidth = context.measureText(name).width;
    context.font = font(400, 20);
    const emojiWidth = context.measureText(reaction.value).width;
    const height = px(36);
    const x = main.rect.x + px(16);
    context.fillStyle = COLORS.overlay;
    roundedPath(context, { x, y: y - height, width: px(12) + emojiWidth + px(8) + nameWidth + px(14), height }, height / 2);
    context.fill();
    context.fillStyle = COLORS.onOverlay;
    context.fillText(reaction.value, x + px(12), y - height / 2 + px(1));
    context.font = font(500, 13);
    context.fillText(name, x + px(12) + emojiWidth + px(8), y - height / 2);
    y -= height + px(8);
  }
}
