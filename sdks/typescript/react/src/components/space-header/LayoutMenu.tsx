import type { RefObject } from "react";
import { ChalkIconButton, ChalkTooltip } from "../chalk-ui";
import { ShellIcon } from "../control-bar/ShellIcon";
export type StageLayoutValue = "grid" | "focus";
export interface LayoutMenuProps {
  readonly layout: StageLayoutValue;
  readonly onLayoutChange: (layout: StageLayoutValue) => void;
  readonly container?: RefObject<HTMLElement | null>;
}
export function LayoutMenu({ layout, onLayoutChange }: LayoutMenuProps) {
  const label = `Switch to ${layout === "grid" ? "spotlight" : "grid"}`;
  return (
    <ChalkTooltip
      trigger={
        <ChalkIconButton className="chalk-shell-layout" aria-label={label} onClick={() => onLayoutChange(layout === "grid" ? "focus" : "grid")}>
          <ShellIcon name={layout === "grid" ? "spot" : "grid"} />
        </ChalkIconButton>
      }
    >
      {label}
    </ChalkTooltip>
  );
}

/** Floats the call in a small always-on-top window, or brings it back. */
export function PopOutButton({ open, onToggle, onWarm }: { readonly open: boolean; readonly onToggle: () => void; readonly onWarm?: () => void }) {
  const label = open ? "Close pop-out" : "Pop out call";
  return (
    <ChalkTooltip
      trigger={
        <ChalkIconButton className="chalk-shell-layout" aria-label={label} aria-pressed={open} onClick={onToggle} onPointerEnter={onWarm} onFocus={onWarm}>
          <ShellIcon name="popOut" />
        </ChalkIconButton>
      }
    >
      {label}
    </ChalkTooltip>
  );
}
