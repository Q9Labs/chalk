import { createPortal } from "react-dom";
import { lazyOrNotice, RefreshPage } from "../../internal/lazy-or-notice";
import { cn } from "../../utils/cn";

/** Sits where the drawing controls would be, so it covers nothing of what is shared. */
export function DrawingUnavailable({ host, className }: { readonly host: HTMLElement | null | undefined; readonly className?: string }) {
  if (!host) return null;
  return createPortal(
    <div role="alert" className={cn("flex shrink-0 items-center gap-2 text-(length:--type-caption) text-[var(--chalk-muted-text)]", className)}>
      Drawing could not load.
      <RefreshPage />
    </div>,
    host,
  );
}

export const lazyShareDrawing = (load: () => Promise<Pick<typeof import("./AnnotationSurface"), "default">>) =>
  lazyOrNotice(
    () => load().then((module) => module.default),
    ({ headerHost, policyHost }) => <DrawingUnavailable host={headerHost ?? policyHost} />,
  );

export const ShareDrawing = lazyShareDrawing(() => import("./AnnotationSurface"));
