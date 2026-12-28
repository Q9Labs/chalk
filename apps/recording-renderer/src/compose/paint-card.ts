// fallow-ignore-file complexity -- drawing code is checked by rendering the fixture lesson (`pnpm run fixture`) and looking at its pictures, which the CRAP estimate cannot see.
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
  const title = card.title === undefined ? [] : [textBlock(kit, inner, card.title, { ...BODY, weight: 600, size: 19, color: COLORS.textStrong })];
  const actions = card.actions.length === 0 || card.closed ? [] : [actionsBlock(kit, inner, card.actions)];
  return [...title, ...card.blocks.flatMap((block) => partsOf(kit, inner, block)), ...actions];
}

type CardPart = SceneCardTile["blocks"][number];
type PartMakers = { readonly [Type in CardPart["type"]]: (kit: PaintKit, inner: Inner, part: Extract<CardPart, { readonly type: Type }>) => readonly Block[] };

const TONES = { default: {}, heading: { weight: 600, color: COLORS.textStrong }, muted: { color: COLORS.mutedText } } as const;

const PARTS: PartMakers = {
  text: (kit, inner, { text, tone }) => [textBlock(kit, inner, text, { ...BODY, ...TONES[tone] })],
  list: (kit, inner, { items, numbered }) => items.map((item, index) => textBlock(kit, inner, item, { ...BODY, marker: numbered ? `${index + 1}.` : "•" })),
  code: (kit, inner, { code }) => [textBlock(kit, inner, code, { ...BODY, size: 14, color: COLORS.softText })],
  timer: (kit, inner, { text }) => [textBlock(kit, inner, text, { ...BODY, weight: 500, color: COLORS.mutedText })],
  image: (kit, inner, { alt }) => [textBlock(kit, inner, alt, { ...BODY, color: COLORS.mutedText })],
  choices: (kit, inner, { label, options }) => [...(label === undefined ? [] : [textBlock(kit, inner, label, BODY)]), ...options.map((option) => optionBlock(kit, inner, option))],
  short_text: (kit, inner, { label, placeholder }) => [textBlock(kit, inner, label, BODY), optionBlock(kit, inner, placeholder ?? "", COLORS.mutedText)],
  rating: (kit, inner, { label, scale, lowLabel, highLabel }) => [textBlock(kit, inner, label, BODY), ratingBlock(kit, inner, scale), ...(lowLabel === undefined && highLabel === undefined ? [] : [endsBlock(kit, inner, lowLabel ?? "", highLabel ?? "")])],
};

function partsOf<Type extends CardPart["type"]>(kit: PaintKit, inner: Inner, part: Extract<CardPart, { readonly type: Type }>): readonly Block[] {
  const make = PARTS[part.type as Type] as (kit: PaintKit, inner: Inner, part: Extract<CardPart, { readonly type: Type }>) => readonly Block[];
  return make(kit, inner, part);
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
