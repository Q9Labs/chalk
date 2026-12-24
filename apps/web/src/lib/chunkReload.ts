import { browserSaysOnline, onceOnline } from "./online";

const RELOAD_GUARD_KEY = "__chalk_chunk_reload_guard_v1";
// A page that has run this long after boot loaded fine, so a later chunk failure (the next deploy) may reload again.
export const HEALTHY_BOOT_MS = 10_000;

let activeCalls = 0;
let reloadDeferred = false;

/**
 * Marks a live call on this page. A reload would tear down its WebRTC media mid-class, so while any call is
 * active a chunk failure only queues the reload, which runs once the last call ends. Returns the way to unmark.
 */
export function markCallActive(): () => void {
  activeCalls++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCalls--;
    if (activeCalls === 0 && reloadDeferred) {
      reloadDeferred = false;
      reloadOnce(true);
    }
  };
}

function shouldReloadOnce(): boolean {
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

function matchesChunkLoadFailure(message: string): boolean {
  const m = message.toLowerCase();
  return m.includes("failed to fetch dynamically imported module") || m.includes("failed to load module script") || m.includes("importing a module script failed") || (m.includes("mime type") && m.includes("text/html")) || m.includes("loading chunk") || m.includes("chunkloaderror");
}

function reasonMessage(reason: unknown): string {
  if ((typeof reason === "object" || typeof reason === "function") && reason !== null && "message" in reason && typeof reason.message === "string") return reason.message;
  return typeof reason === "string" ? reason : "";
}

// The reload that waited for a call to end lands on the invite page the person just left. This marks it, so the page
// does not join them again on its own with their saved name and devices.
const AFTER_CALL_PARAM = "__after_call";

function reloadLatest(afterCall = false): void {
  const url = new URL(window.location.href);
  url.searchParams.set("__reload", Date.now().toString());
  if (afterCall) url.searchParams.set(AFTER_CALL_PARAM, "1");
  window.location.replace(url.toString());
}

/** Whether this page load is the reload that waited for a call to end. Reads the mark once and removes it from the URL. */
export function takeAfterCallReload(): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(window.location.href);
  if (!url.searchParams.has(AFTER_CALL_PARAM)) return false;
  url.searchParams.delete(AFTER_CALL_PARAM);
  window.history.replaceState(window.history.state, "", url.toString());
  return true;
}

export type PageFailure = "chunk_reload" | "unhandled_error" | "unhandled_rejection";
const failureListeners = new Set<(cause: PageFailure) => void>();

/** Tells `listener` about each failure that loses the page's work, before the page reloads. Returns the way to stop. */
export function onPageFailure(listener: (cause: PageFailure) => void): () => void {
  failureListeners.add(listener);
  return () => failureListeners.delete(listener);
}

function announce(cause: PageFailure): void {
  for (const listener of failureListeners) listener(cause);
}

/** Reloads once for a handled chunk-load failure, or after the live call ends. Returns whether a reload is coming. */
export function reloadAfterChunkLoadFailure(reason: unknown): boolean {
  if (typeof window === "undefined" || !matchesChunkLoadFailure(reasonMessage(reason))) return false;
  if (activeCalls > 0) {
    reloadDeferred = true;
    return true;
  }
  return reloadOnce();
}

function reloadOnce(afterCall = false): boolean {
  // Offline, the reload would trade the page for the browser's own error page.
  if (!browserSaysOnline()) {
    void onceOnline().then(() => reloadNow(afterCall));
    return true;
  }
  return reloadNow(afterCall);
}

function reloadNow(afterCall: boolean): boolean {
  if (!shouldReloadOnce()) return false;
  announce("chunk_reload");
  reloadLatest(afterCall);
  return true;
}

export function installChunkLoadAutoReload() {
  if (typeof window === "undefined") return;

  // The guard only stops a loop on a broken deploy. Once this page has run for a while it booted fine, so clear the
  // guard: otherwise the tab could never recover from the next deploy's chunk failure.
  window.setTimeout(() => {
    try {
      sessionStorage.removeItem(RELOAD_GUARD_KEY);
    } catch {
      // Storage is blocked; the guard was never set.
    }
  }, HEALTHY_BOOT_MS);

  window.addEventListener("unhandledrejection", (event) => {
    if (!reloadAfterChunkLoadFailure(event.reason)) announce("unhandled_rejection");
  });

  window.addEventListener("error", (event) => {
    if (!reloadAfterChunkLoadFailure(typeof event.message === "string" ? event.message : "")) announce("unhandled_error");
  });
}
