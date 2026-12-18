import type { ScreenAnnotationResult } from "@q9labsai/chalk-client";

const MESSAGES: Partial<Record<Extract<ScreenAnnotationResult, { readonly kind: "rejected" }>["reason"], string>> = {
  paused: "Annotations are paused.",
  forbidden: "You don't have permission to draw.",
  rate_limited: "Too many marks at once. Wait a moment and try again.",
  capacity: "This page has reached its mark limit.",
  stale_fence: "The page updated. Try drawing again.",
  stale_layer: "The page updated. Try drawing again.",
};

/** What to tell the person whose annotation command was not applied. `result` is null when the command threw. */
export function annotationRejectionMessage(result: ScreenAnnotationResult | null, fallback = "The mark could not be applied."): string {
  return (result?.kind === "rejected" && MESSAGES[result.reason]) || fallback;
}
