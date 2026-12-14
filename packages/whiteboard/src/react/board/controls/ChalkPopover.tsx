import { Popover } from "@base-ui/react/popover";
export { Popover as ChalkPopoverPrimitive };
import { useState, type ReactElement, type ReactNode } from "react";
import { ChalkTooltip } from "./ChalkTooltip";

const NO_SIDEWAYS = { fallbackAxisSide: "none" } as const;

export function ChalkPopover({
  trigger,
  children,
  label,
  className,
  alignOffset = 0,
  align = "start",
  side = "bottom",
  tooltip,
  open,
  onOpenChange,
}: {
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly trigger: ReactElement;
  readonly children: ReactNode;
  readonly label: string;
  readonly className?: string;
  readonly tooltip?: string;
  readonly alignOffset?: number;
  readonly align?: "start" | "end";
  readonly side?: "top" | "bottom";
}) {
  const [holder, setHolder] = useState<HTMLSpanElement | null>(null);
  // A call's root holds and clips the popover, so it is also the room the popover fits in, even in a call embedded in a larger page. Outside a call, the popover keeps the window.
  const root = holder?.closest<HTMLElement>("[data-chalk]") ?? null;
  // Every Chalk popover scrolls inside --available-height, so a tall one never needs the perpendicular axis. Base UI's default would move a call menu that outgrows the space below its trigger beside the trigger instead, over the call.
  return (
    <span ref={setHolder} style={{ display: "contents" }}>
      <Popover.Root open={open} onOpenChange={onOpenChange}>
        {tooltip ? <ChalkTooltip trigger={<Popover.Trigger render={trigger} />}>{tooltip}</ChalkTooltip> : <Popover.Trigger render={trigger} />}
        <Popover.Portal container={root ?? holder}>
          <Popover.Positioner side={side} align={align} alignOffset={alignOffset} sideOffset={8} collisionPadding={8} collisionAvoidance={NO_SIDEWAYS} collisionBoundary={root ?? undefined} className="chalk-popover-positioner">
            <Popover.Popup aria-label={label} data-part="popover" className={["chalk-menu chalk-popover", className].filter(Boolean).join(" ")} style={{ maxHeight: "var(--available-height)", maxWidth: "var(--available-width)", overflowY: "auto", overscrollBehavior: "contain" }}>
              {children}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </span>
  );
}
