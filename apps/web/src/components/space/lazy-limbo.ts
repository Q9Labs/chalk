import { lazy } from "react";

// The joining, waiting and failed surfaces render only after a visitor asks to join.
export const LazyCallLimbo = lazy(() => import("./limbo").then((module) => ({ default: module.CallLimbo })));
export const LazyFailedEntry = lazy(() => import("./limbo").then((module) => ({ default: module.FailedEntry })));

/** Warms the joining and waiting surfaces, so they are ready before the admission answer comes back. */
export function warmLimbo(): void {
  void import("./limbo");
}
