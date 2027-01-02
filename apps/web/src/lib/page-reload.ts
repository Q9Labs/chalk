const RELOAD_GUARD_KEY = "__chalk_chunk_reload_guard_v1";

export function shouldReloadOnce(): boolean {
  try {
    // Prevent infinite reload loops if the new deploy is also broken.
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) === "1") return false;
    sessionStorage.setItem(RELOAD_GUARD_KEY, "1");
    return true;
  } catch {
    // If storage is blocked, still try once per page-load.
    return true;
  }
}

export function clearReloadGuard(): void {
  try {
    sessionStorage.removeItem(RELOAD_GUARD_KEY);
  } catch {
    // Storage is blocked; the guard was never set.
  }
}

// The reload that waited for a call to end lands on the invite page the person just left. This marks it, so the page
// does not join them again on its own with their saved name and devices.
const AFTER_CALL_PARAM = "__after_call";

export function reloadLatest(afterCall = false): void {
  const url = new URL(window.location.href);
  url.searchParams.set("__reload", Date.now().toString());
  if (afterCall) url.searchParams.set(AFTER_CALL_PARAM, "1");
  window.location.replace(url.toString());
}

/** Whether this page load is the reload that waited for a call to end. */
export const isAfterCallReload = (): boolean => new URLSearchParams(window.location.search).has(AFTER_CALL_PARAM);

/** The same answer, for the entrance that acts on it. Reads the mark once and removes it from the URL. */
export function takeAfterCallReload(): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(window.location.href);
  if (!url.searchParams.has(AFTER_CALL_PARAM)) return false;
  url.searchParams.delete(AFTER_CALL_PARAM);
  window.history.replaceState(window.history.state, "", url.toString());
  return true;
}
