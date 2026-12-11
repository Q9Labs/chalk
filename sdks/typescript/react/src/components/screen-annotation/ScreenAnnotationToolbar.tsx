import ArrowUp01Icon from "@hugeicons/core-free-icons/ArrowUp01Icon";
import ArrowUpRight01Icon from "@hugeicons/core-free-icons/ArrowUpRight01Icon";
import CircleIcon from "@hugeicons/core-free-icons/CircleIcon";
import Cursor01Icon from "@hugeicons/core-free-icons/Cursor01Icon";
import Delete02Icon from "@hugeicons/core-free-icons/Delete02Icon";
import Download01Icon from "@hugeicons/core-free-icons/Download01Icon";
import Eraser01Icon from "@hugeicons/core-free-icons/Eraser01Icon";
import HandGrabIcon from "@hugeicons/core-free-icons/HandGrabIcon";
import HighlighterIcon from "@hugeicons/core-free-icons/HighlighterIcon";
import Image01Icon from "@hugeicons/core-free-icons/Image01Icon";
import MinusSignIcon from "@hugeicons/core-free-icons/MinusSignIcon";
import MoreHorizontalIcon from "@hugeicons/core-free-icons/MoreHorizontalIcon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import Redo02Icon from "@hugeicons/core-free-icons/Redo02Icon";
import ShapesIcon from "@hugeicons/core-free-icons/ShapesIcon";
import SquareIcon from "@hugeicons/core-free-icons/SquareIcon";
import TextFontIcon from "@hugeicons/core-free-icons/TextFontIcon";
import Undo02Icon from "@hugeicons/core-free-icons/Undo02Icon";
import { HugeiconsIcon } from "@hugeicons/react";
import { ANNOTATION_SWATCHES } from "@q9labsai/chalk-screen-annotation";
import type { ScreenAnnotationCommand } from "@q9labsai/chalk-client";
import type { ComponentProps, ReactNode } from "react";
import { ChalkMenu, ChalkMenuPrimitive as Menu, ChalkPopover, ChalkTooltip } from "../chalk-ui";
import { penWidth, type AnnotationBrush, type AnnotationStamp, type AnnotationTool } from "./model";

type Icon = ComponentProps<typeof HugeiconsIcon>["icon"];

const shapes = [
  { tool: "line", label: "Line", icon: MinusSignIcon },
  { tool: "arrow", label: "Arrow", icon: ArrowUpRight01Icon },
  { tool: "box", label: "Box", icon: SquareIcon },
  { tool: "circle", label: "Circle", icon: CircleIcon },
] satisfies readonly { tool: AnnotationTool; label: string; icon: Icon }[];

const stamps = [
  { value: "check", glyph: "✓", label: "Check" },
  { value: "cross", glyph: "×", label: "Cross" },
  { value: "star", glyph: "★", label: "Star" },
  { value: "question", glyph: "?", label: "Question" },
  { value: "heart", glyph: "♥", label: "Heart" },
] satisfies readonly { value: AnnotationStamp; glyph: string; label: string }[];

export interface ScreenAnnotationToolbarProps {
  readonly brush: AnnotationBrush;
  readonly defaultColor: string;
  readonly phone: boolean;
  readonly busy?: boolean;
  readonly onBrushChange: (brush: AnnotationBrush) => void;
  readonly onCommand: (command: ScreenAnnotationCommand) => void;
  readonly onSave?: () => void;
  readonly onDownload?: () => void;
  /** Absent on the Board, where the tools stay out like the blank board's. */
  readonly onDone?: () => void;
  /**
   * The Board shows Redo and Clear as buttons and keeps marks, so it has no More menu beside the Board's own.
   * A phone keeps the overflow, as More tools behind an up arrow, because the row is narrow.
   */
  readonly variant?: "share" | "board";
  /** A zoomed Board page: Move scrolls it instead of drawing, and picking any tool draws again. */
  readonly move?: { readonly active: boolean; readonly onChange: (active: boolean) => void };
}

const widths = [
  { label: "Thin", scale: 0.5, height: 3 },
  { label: "Medium", scale: 1, height: 6 },
  { label: "Thick", scale: 2.5, height: 10 },
];

/** The drawing tools in the share header. A phone moves Text into More. */
export function ScreenAnnotationToolbar({ brush, defaultColor, phone, busy, onBrushChange, onCommand, onSave, onDownload, onDone, variant = "share", move }: ScreenAnnotationToolbarProps): React.JSX.Element {
  const board = variant === "board";
  const moving = move?.active === true;
  const paint = brush.color ?? defaultColor;
  const choose = (next: AnnotationBrush) => {
    if (moving) move?.onChange(false);
    onBrushChange(next);
  };
  const pick = (tool: AnnotationTool) => choose({ ...brush, tool, width: penWidth(tool) });
  const holds = (tool: AnnotationTool) => !moving && brush.tool === tool;
  const shape = moving ? undefined : shapes.find((entry) => entry.tool === brush.tool);
  // A phone row has room for one more button, so Move takes the Highlighter's place and the Highlighter waits in More tools.
  const tight = phone && Boolean(move);
  return (
    <div role="toolbar" aria-label="Drawing tools" data-part="screen-annotation-toolbar" className="chalk-hd-tools">
      {move ? <ToolButton label="Move page" pressed={moving} onClick={() => move.onChange(!moving)} icon={HandGrabIcon} /> : null}
      {phone ? null : <ToolButton label="Laser pointer" pressed={holds("pointer")} onClick={() => pick("pointer")} icon={Cursor01Icon} />}
      <ToolButton label="Pen" pressed={holds("pen")} onClick={() => pick("pen")} icon={PencilEdit02Icon} />
      {tight ? null : <ToolButton label="Highlighter" pressed={holds("highlighter")} onClick={() => pick("highlighter")} icon={HighlighterIcon} />}
      <ShapesTool board={board} brush={brush} shape={shape} holds={holds} pick={pick} choose={choose} />
      {phone ? null : <ToolButton label="Text" pressed={holds("text")} onClick={() => pick("text")} icon={TextFontIcon} />}
      <ToolButton label="Eraser" pressed={holds("eraser")} onClick={() => pick("eraser")} icon={Eraser01Icon} />
      <span aria-hidden="true" className="chalk-ann-sep" />
      <ColourTool board={board} brush={brush} defaultColor={defaultColor} paint={paint} onBrushChange={onBrushChange} />
      <ToolButton label="Undo" onClick={() => onCommand({ kind: "undo" })} icon={Undo02Icon} />
      {board && !phone ? (
        <>
          <ToolButton label="Redo" onClick={() => onCommand({ kind: "redo" })} icon={Redo02Icon} />
          <ToolButton label="Clear my marks" onClick={() => onCommand({ kind: "clear", scope: { kind: "mine" } })} icon={Delete02Icon} />
        </>
      ) : (
        <MoreTools board={board} phone={phone} tight={tight} brush={brush} busy={busy} pick={pick} onBrushChange={onBrushChange} onCommand={onCommand} onSave={onSave} onDownload={onDownload} />
      )}
      {onDone ? (
        <button type="button" className="chalk-ann-btn" data-tone="primary" onClick={onDone}>
          Done
        </button>
      ) : null}
    </div>
  );
}

function ToolButton({ label, icon, pressed, onClick }: { readonly label: string; readonly icon: Icon; readonly pressed?: boolean; readonly onClick: () => void }): ReactNode {
  return (
    <ChalkTooltip
      trigger={
        <button type="button" className="chalk-ann-btn" aria-label={label} aria-pressed={pressed} onClick={onClick}>
          <HugeiconsIcon icon={icon} size={18} aria-hidden="true" />
        </button>
      }
    >
      {label}
    </ChalkTooltip>
  );
}

type ToolPicks = {
  readonly board: boolean;
  readonly brush: AnnotationBrush;
};

function ShapesTool({ board, brush, shape, holds, pick, choose }: ToolPicks & { readonly shape: (typeof shapes)[number] | undefined; readonly holds: (tool: AnnotationTool) => boolean; readonly pick: (tool: AnnotationTool) => void; readonly choose: (next: AnnotationBrush) => void }): ReactNode {
  return (
    <ChalkPopover
      label="Shapes"
      side={board ? "top" : "bottom"}
      trigger={
        <button type="button" className="chalk-ann-btn" aria-label="Shapes" aria-pressed={Boolean(shape) || holds("stamp")}>
          <HugeiconsIcon icon={shape?.icon ?? ShapesIcon} size={18} aria-hidden="true" />
        </button>
      }
    >
      <div className="chalk-ann-stamps" role="group" aria-label="Shapes">
        {shapes.map(({ tool, label, icon }) => (
          <button key={tool} type="button" className="chalk-ann-stamp" aria-label={label} aria-pressed={holds(tool)} onClick={() => pick(tool)}>
            <HugeiconsIcon icon={icon} size={18} aria-hidden="true" />
          </button>
        ))}
      </div>
      <div className="chalk-ann-stamps" role="group" aria-label="Stamps">
        {stamps.map(({ value, glyph, label }) => (
          <button key={value} type="button" className="chalk-ann-stamp" aria-label={`${label} stamp`} aria-pressed={holds("stamp") && brush.stamp === value} onClick={() => choose({ ...brush, tool: "stamp", width: penWidth("stamp"), stamp: value })}>
            {glyph}
          </button>
        ))}
      </div>
    </ChalkPopover>
  );
}

function ColourTool({ board, brush, defaultColor, paint, onBrushChange }: ToolPicks & { readonly defaultColor: string; readonly paint: string; readonly onBrushChange: (brush: AnnotationBrush) => void }): ReactNode {
  return (
    <ChalkPopover
      label="Colour"
      side={board ? "top" : "bottom"}
      align="end"
      trigger={
        <button type="button" className="chalk-ann-btn" aria-label="Colour">
          <span aria-hidden="true" className="chalk-ann-dot" style={{ backgroundColor: paint }} />
        </button>
      }
    >
      <div className="chalk-ann-stamps" role="group" aria-label="Colour">
        {[{ label: "My colour", value: defaultColor }, ...ANNOTATION_SWATCHES].map(({ label, value }) => (
          <button key={label} type="button" className="chalk-ann-stamp" aria-label={label} aria-pressed={paint === value} onClick={() => onBrushChange({ ...brush, color: value === defaultColor ? undefined : value })}>
            <span aria-hidden="true" className="chalk-ann-swatch" style={{ backgroundColor: value }} />
          </button>
        ))}
      </div>
      <div className="chalk-ann-width" role="group" aria-label="Stroke width">
        {widths.map(({ label, scale, height }) => {
          const width = Math.round(penWidth(brush.tool) * scale);
          return (
            <button key={label} type="button" aria-label={label} aria-pressed={brush.width === width} onClick={() => onBrushChange({ ...brush, width })}>
              <i style={{ height }} />
            </button>
          );
        })}
      </div>
    </ChalkPopover>
  );
}

type MoreToolsProps = ToolPicks & Pick<ScreenAnnotationToolbarProps, "phone" | "busy" | "onBrushChange" | "onCommand" | "onSave" | "onDownload"> & { readonly tight: boolean; readonly pick: (tool: AnnotationTool) => void };

/** The overflow menu: tools a phone has no room for, Redo, Clear, and Save or Download when offered. */
function MoreTools({ board, phone, tight, brush, busy, pick, onBrushChange, onCommand, onSave, onDownload }: MoreToolsProps): ReactNode {
  return (
    <ChalkMenu
      side={board ? "top" : "bottom"}
      trigger={
        <button type="button" className="chalk-ann-btn" aria-label={board ? "More tools" : "More"}>
          <HugeiconsIcon icon={board ? ArrowUp01Icon : MoreHorizontalIcon} size={18} aria-hidden="true" />
        </button>
      }
    >
      {phone ? (
        <>
          {tight ? (
            <Menu.Item className="chalk-menu-item" onClick={() => pick("highlighter")}>
              <HugeiconsIcon icon={HighlighterIcon} size={18} aria-hidden="true" />
              Highlighter
            </Menu.Item>
          ) : null}
          <Menu.Item className="chalk-menu-item" onClick={() => pick("pointer")}>
            <HugeiconsIcon icon={Cursor01Icon} size={18} aria-hidden="true" />
            Laser pointer
          </Menu.Item>
          <Menu.Item className="chalk-menu-item" onClick={() => pick("text")}>
            <HugeiconsIcon icon={TextFontIcon} size={18} aria-hidden="true" />
            Text
          </Menu.Item>
        </>
      ) : null}
      <Menu.Item className="chalk-menu-item" onClick={() => onCommand({ kind: "redo" })}>
        <HugeiconsIcon icon={Redo02Icon} size={18} aria-hidden="true" />
        Redo
      </Menu.Item>
      {board ? null : (
        <Menu.CheckboxItem className="chalk-menu-item" checked={!brush.keep} onCheckedChange={(fade) => onBrushChange({ ...brush, keep: !fade })} closeOnClick={false}>
          <span>Marks fade</span>
          <span className="chalk-shell-menu-switch" aria-hidden="true">
            <span className="chalk-switch" aria-checked={!brush.keep}>
              <span />
            </span>
          </span>
        </Menu.CheckboxItem>
      )}
      <Menu.Item className="chalk-menu-item" onClick={() => onCommand({ kind: "clear", scope: { kind: "mine" } })}>
        <HugeiconsIcon icon={Delete02Icon} size={18} aria-hidden="true" />
        Clear my marks
      </Menu.Item>
      {onSave || onDownload ? <Menu.Separator className="chalk-shell-menu-separator" /> : null}
      {onSave ? (
        <Menu.Item className="chalk-menu-item" disabled={busy} onClick={onSave}>
          <HugeiconsIcon icon={Image01Icon} size={18} aria-hidden="true" />
          Save to board
        </Menu.Item>
      ) : null}
      {onDownload ? (
        <Menu.Item className="chalk-menu-item" disabled={busy} onClick={onDownload}>
          <HugeiconsIcon icon={Download01Icon} size={18} aria-hidden="true" />
          Download image
        </Menu.Item>
      ) : null}
    </ChalkMenu>
  );
}
