import { forwardRef, type CSSProperties, type HTMLAttributes } from "react";

import { cn } from "../../utils/cn";
import { CLASSIC_PANEL_CLASSES, type ChalkTone } from "./common";

const CLASSIC_FOCUS_CLASSES = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--chalk-app-control-active-line,var(--chalk-focus))] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--chalk-app-canvas,var(--chalk-canvas))]";

function mergeStyle(style: CSSProperties | undefined, position: CSSProperties["position"] = "relative"): CSSProperties {
  return { position, ...style };
}

export interface ChalkPanelProps extends HTMLAttributes<HTMLDivElement> {
  readonly tone?: ChalkTone;

  readonly contentClassName?: string;
}

export const ChalkPanel = forwardRef<HTMLDivElement, ChalkPanelProps>(function ChalkPanel({ children, className, contentClassName, tone = "neutral", style, ...props }, ref) {
  return (
    <div ref={ref} className={cn(cn(CLASSIC_PANEL_CLASSES, CLASSIC_FOCUS_CLASSES, "relative rounded-xl p-4 text-[var(--chalk-app-text,var(--chalk-text))] shadow-[var(--chalk-app-shadow-sm,var(--chalk-shadow))]"), className)} style={mergeStyle(style)} {...props}>
      <div className={cn("relative z-[1]", contentClassName)}>{children}</div>
    </div>
  );
});

ChalkPanel.displayName = "ChalkPanel";
