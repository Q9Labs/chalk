import { Path2D } from "@napi-rs/canvas";
import { getParticipantColor } from "@q9labsai/chalk-react/headless";
import { createFacehashScene } from "@q9labsai/facehash";
import { COLORS, drawCovered, type PaintKit } from "./draw.js";
import type { Rect, SceneParticipant } from "./scene.js";

/** The live call's avatar: the person's picture, or the face generated from their name. `rect` is square. */
export async function paintFace(kit: PaintKit, participant: SceneParticipant, rect: Rect): Promise<void> {
  const { context } = kit;
  context.save();
  context.beginPath();
  context.arc(rect.x + rect.width / 2, rect.y + rect.height / 2, rect.width / 2, 0, Math.PI * 2);
  context.clip();
  if (participant.avatarAssetId === undefined) paintGeneratedFace(kit, participant.displayName || participant.id, rect);
  else drawCovered(context, await kit.loadAsset(participant.avatarAssetId), rect);
  context.restore();
}

/** FacehashSceneSvg, drawn on a canvas: the same 100-unit box, projection, eyes and letter. */
function paintGeneratedFace({ context, faceFontFamilies }: PaintKit, name: string, rect: Rect): void {
  const { data, faceBox, faceGeometry, initialLayout, projection } = createFacehashScene({ name, colorsLength: 1, intensity3d: "dramatic" });
  context.fillStyle = getParticipantColor(name).primary;
  context.fillRect(rect.x, rect.y, rect.width, rect.height);
  context.translate(rect.x, rect.y);
  context.scale(rect.width / 100, rect.height / 100);
  context.translate(projection.translateX + 50, projection.translateY + 50);
  context.transform(1, 0, Math.tan((projection.skewX * Math.PI) / 180), 1, 0, 0);
  context.transform(1, Math.tan((projection.skewY * Math.PI) / 180), 0, 1, 0, 0);
  context.scale(projection.scaleX, projection.scaleY);
  context.translate(-50, -50);
  context.fillStyle = COLORS.onOverlay;
  context.save();
  context.translate(faceBox.x, faceBox.y);
  context.scale(faceBox.width / faceGeometry.viewBox.width, faceBox.height / faceGeometry.viewBox.height);
  for (const path of [...faceGeometry.leftEyePaths, ...faceGeometry.rightEyePaths]) context.fill(new Path2D(path));
  context.restore();
  context.font = `700 ${initialLayout.fontSize}px ${faceFontFamilies}`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(data.initial, initialLayout.x, initialLayout.y);
}
