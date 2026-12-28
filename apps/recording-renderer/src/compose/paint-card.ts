import { COLORS, ellipsize, fillReadingText, roundedPath, strokeTile, TILE_RADIUS, wrapText, type PaintKit } from "./draw.js";
import type { SceneCardTile } from "./scene.js";

// token-ratchet-ignore: canvas pixels on the 1280-wide picture, where CSS spacing tokens do not exist.
const SPACE = { inset: 16, block: 10, control: 6, line: 1.35 } as const;

/** Draws one block at `y` and returns its height. A height is measured first, so a block that does not fit is never half drawn. */
interface Block {
  readonly height: number;
  readonly draw: (y: number) => void;
}

/** The live card's look, sized to what it holds and never taller than its place. */
export function paintCard(kit: PaintKit, card: SceneCardTile): void {
  const { context, px } = kit;
  const inner = { x: card.rect.x + px(SPACE.inset), width: card.rect.width - px(SPACE.inset * 2) };
  const blocks = [senderBlock(kit, card, inner), ...contentBlocks(kit, card, inner)];
  const room = card.rect.height - px(SPACE.inset * 2);
  const shown: Block[] = [];
  let used = 0;
  for (const block of blocks) {
    const next = used + (shown.length === 0 ? 0 : px(SPACE.block)) + block.height;
    if (next > room) break;
    shown.push(block);
    used = next;
  }
  const rect = { ...card.rect, height: used + px(SPACE.inset * 2) };
  context.fillStyle = COLORS.hover;
  roundedPath(context, rect, px(TILE_RADIUS));
  context.fill();
  strokeTile(kit, rect, COLORS.lineStrong, px(1));
  context.textBaseline = "middle";
  let y = rect.y + px(SPACE.inset);
  for (const block of shown) {
    block.draw(y);
    y += block.height + px(SPACE.block);
  }
}

interface Inner {
  readonly x: number;
  readonly width: number;
}

function senderBlock(kit: PaintKit, card: SceneCardTile, { x, width }: Inner): Block {
  const { context, px, font } = kit;
  const height = px(20);
  return {
    height,
    draw(y) {
      const middle = y + height / 2;
      context.font = font(500, 14);
      context.fillStyle = COLORS.mutedText;
      const name = ellipsize(context, card.senderName, width - px(100));
      fillReadingText(context, name, x, middle);
      const badge = { x: x + context.measureText(name).width + px(8), y: middle - px(9), width: px(26), height: px(18) };
      if (card.closed) {
        context.textAlign = "right";
        context.fillText("Closed", x + width, middle);
      }
      context.fillStyle = COLORS.washStrong;
      roundedPath(context, badge, px(5));
      context.fill();
      context.fillStyle = COLORS.softText;
      context.font = font(600, 11);
      context.textAlign = "center";
      context.fillText("AI", badge.x + badge.width / 2, middle);
    },
  };
}

function contentBlocks(kit: PaintKit, card: SceneCardTile, inner: Inner): readonly Block[] {
  const paragraph = (text: string, look: Partial<TextLook> = {}): Block => textBlock(kit, inner, text, { ...BODY, ...look });
  const label = (text: string | undefined): readonly Block[] => (text === undefined ? [] : [paragraph(text)]);
  const blocks: Block[] = card.title === undefined ? [] : [paragraph(card.title, { weight: 600, size: 19, color: COLORS.textStrong })];
  for (const block of card.blocks) {
    if (block.type === "text") blocks.push(paragraph(block.text, block.tone === "heading" ? { weight: 600, color: COLORS.textStrong } : block.tone === "muted" ? { color: COLORS.mutedText } : {}));
    else if (block.type === "list") blocks.push(...block.items.map((item, index) => paragraph(item, { marker: block.numbered ? `${index + 1}.` : "•" })));
    else if (block.type === "code") blocks.push(paragraph(block.code, { size: 14, color: COLORS.softText }));
    else if (block.type === "timer") blocks.push(paragraph(block.text, { weight: 500, color: COLORS.mutedText }));
    else if (block.type === "image") blocks.push(paragraph(block.alt, { color: COLORS.mutedText }));
    else if (block.type === "choices") blocks.push(...label(block.label), ...block.options.map((option) => optionBlock(kit, inner, option)));
    else if (block.type === "short_text") blocks.push(paragraph(block.label), optionBlock(kit, inner, block.placeholder ?? "", COLORS.mutedText));
    else blocks.push(paragraph(block.label), ratingBlock(kit, inner, block.scale), ...(block.lowLabel === undefined && block.highLabel === undefined ? [] : [endsBlock(kit, inner, block.lowLabel ?? "", block.highLabel ?? "")]));
  }
  if (card.actions.length > 0 && !card.closed) blocks.push(actionsBlock(kit, inner, card.actions));
  return blocks;
}

interface TextLook {
  readonly weight: number;
  readonly size: number;
  readonly color: string;
  readonly marker?: string;
}

const BODY: TextLook = { weight: 400, size: 16, color: COLORS.text };
const MOST_LINES = 12;

function textBlock({ context, px, font }: PaintKit, { x, width }: Inner, text: string, { weight, size, color, marker }: TextLook): Block {
  const indent = marker === undefined ? 0 : px(22);
  const lineHeight = px(size * SPACE.line);
  context.font = font(weight, size);
  const lines = wrapText(context, text, width - indent, MOST_LINES);
  return {
    height: lines.length * lineHeight,
    draw(y) {
      context.font = font(weight, size);
      context.fillStyle = color;
      context.textAlign = "left";
      if (marker !== undefined) context.fillText(marker, x, y + lineHeight / 2);
      for (const [index, line] of lines.entries()) fillReadingText(context, line, x + indent, y + lineHeight * (index + 0.5));
    },
  };
}

function control({ context, px }: PaintKit, rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): void {
  context.fillStyle = COLORS.pressed;
  roundedPath(context, rect, px(8));
  context.fill();
  context.strokeStyle = COLORS.lineStrong;
  context.lineWidth = px(1);
  context.stroke();
}

function optionBlock(kit: PaintKit, { x, width }: Inner, label: string, color: string = COLORS.text): Block {
  const { context, px, font } = kit;
  const height = px(38);
  return {
    height,
    draw(y) {
      control(kit, { x, y, width, height });
      context.font = font(500, 16);
      context.fillStyle = color;
      fillReadingText(context, ellipsize(context, label, width - px(28)), x + px(14), y + height / 2);
    },
  };
}

function ratingBlock(kit: PaintKit, { x, width }: Inner, scale: number): Block {
  const { context, px, font } = kit;
  const height = px(34);
  const gap = px(SPACE.control);
  const each = (width - gap * (scale - 1)) / scale;
  return {
    height,
    draw(y) {
      for (let index = 0; index < scale; index += 1) {
        const left = x + index * (each + gap);
        control(kit, { x: left, y, width: each, height });
        context.font = font(500, 15);
        context.fillStyle = COLORS.text;
        context.textAlign = "center";
        context.fillText(String(index + 1), left + each / 2, y + height / 2);
      }
    },
  };
}

function endsBlock({ context, px, font }: PaintKit, { x, width }: Inner, low: string, high: string): Block {
  const height = px(16);
  return {
    height,
    draw(y) {
      context.font = font(400, 13);
      context.fillStyle = COLORS.mutedText;
      context.textAlign = "left";
      context.fillText(ellipsize(context, low, width / 2 - px(4)), x, y + height / 2);
      context.textAlign = "right";
      context.fillText(ellipsize(context, high, width / 2 - px(4)), x + width, y + height / 2);
    },
  };
}

function actionsBlock(kit: PaintKit, { x, width }: Inner, actions: SceneCardTile["actions"]): Block {
  const { context, px, font } = kit;
  const height = px(34);
  const gap = px(SPACE.control);
  return {
    height,
    draw(y) {
      context.font = font(600, 14);
      let right = x + width;
      // From the right, as on the live card, and only as many as fit on one row.
      for (const { label, primary } of actions.toReversed()) {
        const shown = ellipsize(context, label, width / 2);
        const buttonWidth = context.measureText(shown).width + px(28);
        const rect = { x: right - buttonWidth, y, width: buttonWidth, height };
        if (rect.x < x) break;
        control(kit, rect);
        if (primary) {
          context.fillStyle = COLORS.accent;
          context.fill();
        }
        context.fillStyle = primary ? COLORS.accentText : COLORS.text;
        context.textAlign = "center";
        context.fillText(shown, rect.x + buttonWidth / 2, y + height / 2);
        right = rect.x - gap;
      }
    },
  };
}
