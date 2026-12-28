import { ComputerScreenShareIcon, WavingHand01Icon } from "@hugeicons/core-free-icons";
import { paintAnnotation } from "@q9labsai/chalk-screen-annotation";
import { COLORS, drawIcon, ellipsize, roundedPath, strokeTile, TILE_RADIUS, type PaintKit } from "./draw.js";
import { pageRect } from "./page-rect.js";
import { paintFace } from "./paint-face.js";
import type { Rect, SceneParticipant, SceneTile } from "./scene.js";

type Tile<Kind extends SceneTile["kind"]> = Kind extends unknown ? Extract<SceneTile, { kind: Kind }> : never;

export async function paintTile(kit: PaintKit, tile: SceneTile): Promise<void> {
  if (tile.kind === "participant") await paintParticipantTile(kit, tile);
  else if (tile.kind === "more") paintMoreTile(kit, tile);
  else await paintSharedTile(kit, tile);
}

async function paintSharedTile(kit: PaintKit, tile: Tile<"document" | "whiteboard" | "screen_share">): Promise<void> {
  if (tile.kind === "document") await paintDocumentTile(kit, tile);
  else if (tile.kind === "whiteboard") await paintWhiteboardTile(kit, tile);
  else paintScreenTile(kit, tile);
}

/** Leaves a hole for the video the compositor places underneath, with rounded corners. */
export function clearVideo({ context }: PaintKit, rect: Rect, radius: number, paintOver?: () => void): void {
  context.save();
  roundedPath(context, rect, radius);
  context.clip();
  context.clearRect(rect.x, rect.y, rect.width, rect.height);
  paintOver?.();
  context.restore();
}

function fillTile(kit: PaintKit, rect: Rect, color: string): void {
  kit.context.fillStyle = color;
  roundedPath(kit.context, rect, kit.px(TILE_RADIUS));
  kit.context.fill();
}

async function paintWhiteboardTile(kit: PaintKit, tile: Tile<"whiteboard">): Promise<void> {
  fillTile(kit, tile.rect, COLORS.raised);
  if (tile.board !== undefined) {
    kit.context.save();
    roundedPath(kit.context, tile.rect, kit.px(TILE_RADIUS));
    kit.context.clip();
    await kit.drawWhiteboard(kit.context, { ...tile, board: tile.board }, tile.rect);
    kit.context.restore();
  }
  strokeTile(kit, tile.rect, COLORS.lineStrong, kit.px(1));
}

/** The whole page, as large as it fits, or the part of it the presenter zoomed to. */
async function paintDocumentTile(kit: PaintKit, { rect, pageAssetId, view, ink }: Tile<"document">): Promise<void> {
  fillTile(kit, rect, COLORS.raised);
  const page = await kit.loadAsset(pageAssetId);
  kit.context.save();
  roundedPath(kit.context, rect, kit.px(TILE_RADIUS));
  kit.context.clip();
  kit.context.imageSmoothingQuality = "high";
  const pageAt = pageRect(page, rect, view);
  kit.context.drawImage(page, pageAt.x, pageAt.y, pageAt.width, pageAt.height);
  if (ink !== undefined) paintAnnotation(kit.context, { rect: pageAt, clip: rect, marks: ink.marks, nowMs: ink.atMs });
  kit.context.restore();
  strokeTile(kit, rect, COLORS.lineStrong, kit.px(1));
}

function paintScreenTile(kit: PaintKit, tile: Tile<"screen_share">): void {
  const { annotation } = tile;
  if (tile.video === undefined) paintUnavailableScreen(kit, tile);
  else {
    clearVideo(kit, tile.rect, kit.px(TILE_RADIUS), () => {
      if (annotation !== undefined) paintAnnotation(kit.context, { rect: annotation.content, marks: annotation.marks, nowMs: annotation.atMs });
    });
  }
  strokeTile(kit, tile.rect, COLORS.lineStrong, kit.px(1));
}

// Matches the live ScreenShareView empty state, for gaps in the shared screen.
function paintUnavailableScreen(kit: PaintKit, { rect, participant }: Tile<"screen_share">): void {
  const { context, px, font } = kit;
  fillTile(kit, rect, COLORS.raised);
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  const iconSize = px(20);
  drawIcon(kit, ComputerScreenShareIcon, centerX - iconSize / 2, centerY - px(40), iconSize, COLORS.mutedText);
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = font(600, 14);
  context.fillStyle = COLORS.text;
  context.fillText(ellipsize(context, "Screen share unavailable", rect.width - px(32)), centerX, centerY);
  context.font = font(400, 13);
  context.fillStyle = COLORS.mutedText;
  context.fillText(ellipsize(context, `${participant.displayName}’s screen isn’t available at this moment.`, rect.width - px(32)), centerX, centerY + px(22));
}

function paintMoreTile(kit: PaintKit, { rect, count }: Tile<"more">): void {
  const { context, px, font } = kit;
  fillTile(kit, rect, COLORS.raised);
  strokeTile(kit, rect, COLORS.lineStrong, px(1));
  context.fillStyle = COLORS.mutedText;
  context.font = font(500, 12);
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(`+${count} more`, rect.x + rect.width / 2, rect.y + rect.height / 2);
}

async function paintParticipantTile(kit: PaintKit, { rect, participant, prominent, video }: Tile<"participant">): Promise<void> {
  const { px } = kit;
  if (video === undefined) {
    fillTile(kit, rect, COLORS.raised);
    const shorter = Math.min(rect.width, rect.height);
    const size = prominent ? shorter * 0.4 : Math.max(px(40), Math.min(px(132), shorter * 0.58));
    await paintFace(kit, participant, { x: rect.x + (rect.width - size) / 2, y: rect.y + (rect.height - size) / 2, width: size, height: size });
  } else clearVideo(kit, rect, px(TILE_RADIUS));
  strokeTile(kit, rect, COLORS.lineStrong, px(1));
  if (participant.speaking) paintSpeakingBand(kit, rect);
  paintNameTag(kit, rect, participant, prominent);
}

/** The live tile's band: white, with a dark edge inside it so it also shows on a bright picture. */
function paintSpeakingBand(kit: PaintKit, rect: Rect): void {
  const { context, px } = kit;
  strokeTile(kit, rect, COLORS.scrim, px(4));
  context.globalAlpha = 0.9;
  strokeTile(kit, rect, COLORS.onOverlay, px(3));
  context.globalAlpha = 1;
}

// token-ratchet-ignore: canvas pixels on the 1280-wide picture, where CSS spacing tokens do not exist.
const TAG = { inset: 8, height: 24, padding: 8, gap: 6, radius: 6, icon: 14, weight: 500, size: 12 } as const;
// token-ratchet-ignore: canvas pixels on the 1280-wide picture, where CSS spacing tokens do not exist.
const PROMINENT_TAG = { inset: 16, height: 36, padding: 14, gap: 8, radius: 8, icon: 20, weight: 600, size: 20 } as const;

function paintNameTag(kit: PaintKit, rect: Rect, participant: SceneParticipant, prominent: boolean): void {
  const { context, px, font } = kit;
  const tag = prominent ? PROMINENT_TAG : TAG;
  const hand = participant.handRaised ? px(tag.gap + tag.icon) : 0;
  context.font = font(tag.weight, tag.size);
  const label = ellipsize(context, participant.displayName, rect.width - px(tag.inset * 2 + tag.padding * 2) - hand);
  const labelWidth = context.measureText(label).width;
  const height = px(tag.height);
  const x = rect.x + px(tag.inset);
  const y = rect.y + rect.height - px(tag.inset) - height;
  context.fillStyle = COLORS.overlay;
  roundedPath(context, { x, y, width: px(tag.padding * 2) + labelWidth + hand, height }, px(tag.radius));
  context.fill();
  context.fillStyle = COLORS.onOverlay;
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.fillText(label, x + px(tag.padding), y + height / 2 + px(0.5));
  if (participant.handRaised) drawIcon(kit, WavingHand01Icon, x + px(tag.padding + tag.gap) + labelWidth, y + (height - px(tag.icon)) / 2, px(tag.icon), COLORS.overlayWarning);
}
