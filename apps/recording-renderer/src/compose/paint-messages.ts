import type { SceneMessage } from "./chat.js";
import { COLORS, ellipsize, fillReadingText, roundedPath, wrapText, type PaintKit } from "./draw.js";
import type { SceneTile } from "./scene.js";

// token-ratchet-ignore: canvas pixels on the 1280-wide picture, where CSS spacing tokens do not exist.
const MESSAGE = { inset: 16, side: 16, end: 10, line: 25, radius: 14, gap: 8, size: 18, lines: 3, widest: 560 } as const;

/** Chat over the big area's bottom left corner, clear of the name in it. Returns the height left above it. */
export function paintMessages({ context, px, font }: PaintKit, messages: readonly SceneMessage[], main: SceneTile): number {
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
