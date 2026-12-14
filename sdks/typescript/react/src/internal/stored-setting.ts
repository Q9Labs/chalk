import { useSyncExternalStore } from "react";

/**
 * An on/off preference kept in localStorage under `name`, shared by every hook on the page and by other tabs. It is on
 * unless the stored value is "off". Private or blocked storage keeps the choice for this page only.
 */
export function storedSetting(name: string): () => readonly [boolean, (enabled: boolean) => void] {
  const listeners = new Set<() => void>();
  let fallback = true;
  const read = (): boolean => {
    try {
      return localStorage.getItem(name) !== "off";
    } catch {
      return fallback;
    }
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    window.addEventListener("storage", listener);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", listener);
    };
  };
  const write = (next: boolean): void => {
    fallback = next;
    try {
      localStorage.setItem(name, next ? "on" : "off");
    } catch {
      /* Private or blocked storage: keep this page's setting. */
    }
    for (const listener of listeners) listener();
  };
  return function useStoredSetting() {
    return [useSyncExternalStore(subscribe, read, () => true), write] as const;
  };
}
