import { useCallback, useRef } from "react";

/** Whether this key press turns the page. Typing never does. */
export function documentKeyTurnEvent(event: Pick<KeyboardEvent, "key" | "target" | "defaultPrevented">): boolean {
  if (event.defaultPrevented || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return false;
  const target = event.target;
  return !(target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]'));
}

/** Left and right turn the page while the element the returned ref is on is up. The ref removes its own listener, because React 18 ignores a cleanup a ref returns. */
export function useArrowKeyTurns(enabled: boolean, page: number, onTurn: (page: number) => void): (element: HTMLElement | null) => void {
  const latest = useRef({ page, onTurn });
  latest.current = { page, onTurn };
  const detach = useRef<(() => void) | undefined>(undefined);
  return useCallback(
    (element: HTMLElement | null) => {
      detach.current?.();
      detach.current = undefined;
      if (!enabled || !element) return;
      const key = (event: KeyboardEvent) => {
        if (!documentKeyTurnEvent(event)) return;
        event.preventDefault();
        latest.current.onTurn(latest.current.page + (event.key === "ArrowRight" ? 1 : -1));
      };
      window.addEventListener("keydown", key);
      detach.current = () => window.removeEventListener("keydown", key);
    },
    [enabled],
  );
}
