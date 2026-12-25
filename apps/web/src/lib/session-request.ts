declare global {
  interface Window {
    /** The session answer the start-a-call page asks for before the app loads. */
    chalkEarlySession?: Promise<Response>;
  }
}

/** A check that hangs must not keep a visitor off the entrance for good. */
const EARLY_SESSION_TIMEOUT_MS = 10_000;

export function requestSession(signal?: AbortSignal): Promise<Response> {
  return fetch("/auth/session", { headers: { Accept: "application/json" }, cache: "no-store", ...(signal ? { signal } : {}) });
}

/** Asks who is signed in while the app still downloads. */
export function startEarlySession(): void {
  const session = requestSession(typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(EARLY_SESSION_TIMEOUT_MS) : undefined);
  session.catch(() => undefined); // Whoever takes the answer handles its failure.
  window.chalkEarlySession = session;
}

/** The early answer, once. Every later check asks the server again, so a signed-out answer never outlives a sign-in. */
export function takeEarlySession(): Promise<Response> | undefined {
  const session = globalThis.window?.chalkEarlySession;
  if (session) delete window.chalkEarlySession;
  return session;
}
