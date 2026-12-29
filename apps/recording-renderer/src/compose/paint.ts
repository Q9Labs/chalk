import { COLORS, createPaintKit, drawContained, ellipsize, roundedPath, type PaintKit, type PaintKitOptions } from "./draw.js";
import { paintCard } from "./paint-card.js";
import { paintMessages } from "./paint-messages.js";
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
      paintOverTiles(kit, scene);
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

function paintOverTiles(kit: PaintKit, scene: Scene): void {
  const [main] = scene.tiles;
  if (scene.card !== undefined) paintCard(kit, scene.card);
  if (main !== undefined) paintReactions(kit, scene, main, paintMessages(kit, scene.messages, main));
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
