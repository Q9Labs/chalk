import { peekDeviceCapability } from "@q9labsai/chalk-client";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { LOW_TIER_MAX_SEATS, MAX_SEATS, seatLayout, type SeatRect } from "./pop-out-layout";
import { EMPTY_SEATING, planSeating, type SeatingPlan } from "./pop-out-seating";

export interface WindowSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The window's content size, followed by a ResizeObserver from the window itself, so a drag on the window's corner
 * relays out the seats. The window is never resized from here; the person sizes it.
 */
export function useWindowSize(view: Window): { readonly size: WindowSize; readonly measure: (root: HTMLElement | null) => (() => void) | undefined } {
  const [size, setSize] = useState<WindowSize>(() => ({ width: view.innerWidth, height: view.innerHeight }));
  const measure = useCallback(
    (root: HTMLElement | null) => {
      const Observer = (view as Window & { readonly ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
      if (!root || !Observer) return undefined;
      const observer = new Observer(([entry]) => {
        if (!entry) return;
        const next = { width: Math.round(entry.contentRect.width), height: Math.round(entry.contentRect.height) };
        setSize((current) => (current.width === next.width && current.height === next.height ? current : next));
      });
      observer.observe(root);
      return () => observer.disconnect();
    },
    [view],
  );
  return { size, measure };
}

const noSubscription = () => () => undefined;

/** Four seats, or two while the device tier reports a low-end device, following the tier as it changes mid-call. */
export function useSeatCap(): number {
  const capability = peekDeviceCapability();
  const low = useSyncExternalStore(
    capability?.subscribe ?? noSubscription,
    () => capability?.getState().tier === "low",
    () => false,
  );
  return low ? LOW_TIER_MAX_SEATS : MAX_SEATS;
}

/**
 * Who sits where in the gallery at this size. The seat count remembers the last one shown, so a resize needs 12px of
 * slack before it adds a seat; the seating remembers who sat where, so seats only change for a raised hand or sustained speech.
 */
export function useGallery(view: Window, people: readonly Participant[], size: WindowSize, maxSeats: number): SeatingPlan & { readonly rects: readonly SeatRect[] } {
  const [shownSeats, setShownSeats] = useState<number | undefined>(undefined);
  const rects = seatLayout({ ...size, people: people.length, maxSeats, previousSeats: shownSeats });
  if (rects.length !== shownSeats) setShownSeats(rects.length);
  // The seating is history, not render state: who sat where and who has been speaking for how long.
  const seating = useRef(EMPTY_SEATING);
  const plan = planSeating(seating.current, people, rects.length, Date.now());
  seating.current = plan.state;
  useWake(view, plan.wakeInMs);
  return { ...plan, rects };
}

/**
 * Renders again after `inMs`, on the floating window's own timers (a hidden call tab's timers are throttled), when a
 * hidden speaker is due a seat or a reaction badge runs out.
 */
export function useWake(view: Window, inMs: number | undefined): void {
  const [, wake] = useState(0);
  useLayoutEffect(() => {
    if (inMs === undefined) return undefined;
    const timer = view.setTimeout(() => wake((count) => count + 1), Math.max(0, inMs));
    return () => view.clearTimeout(timer);
  }, [inMs, view]);
}
