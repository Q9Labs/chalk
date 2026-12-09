/** The API error code for a call asked to wait while room for it starts. */
export const CAPACITY_WAIT_CODE = "media.capacity_wait";
/** How long a call waits for room in all before it reports that the call could not start. */
export const CAPACITY_WAIT_BUDGET_MS = 180_000;

/** Where a call stands while it waits for room: how long it has waited and how long until it asks again. */
export type CapacityWait = { readonly waitedMs: number; readonly nextAttemptMs: number };

/** Reads a `Retry-After` header in seconds; a missing or invalid one means a 15 second wait. */
export function retryAfterHeaderMs(header: string | null | undefined): number {
  const seconds = Number(header || 15);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 15_000;
}

/**
 * How long to wait before asking again: the server's wait spread by ±20% so a crowd that was
 * refused together does not come back together, between 1 and 30 seconds.
 */
export function capacityWaitDelayMs(retryAfterMs: number, random: () => number = Math.random): number {
  return Math.min(30_000, Math.max(1000, Math.round(retryAfterMs * (0.8 + 0.4 * random()))));
}

/** The wait a failed answer asks for when it is a capacity wait, in milliseconds. */
export async function capacityWaitOfResponse(response: Response): Promise<number | undefined> {
  if (response.status !== 503) return undefined;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  const error = typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
  return typeof error === "object" && error !== null && "code" in error && error.code === CAPACITY_WAIT_CODE ? retryAfterHeaderMs(response.headers.get("retry-after")) : undefined;
}

export type CapacityWaitOptions = {
  /** Called before each wait, so the caller can show that the call is getting ready. */
  readonly onCapacityWait?: (wait: CapacityWait) => void;
  /** Stops asking: aborting it cancels the request in flight and any wait. */
  readonly signal?: AbortSignal;
  /** @internal Deterministic time for tests. */
  readonly now?: () => number;
  /** @internal Deterministic jitter for tests. */
  readonly random?: () => number;
  /** @internal Deterministic waiting for tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Wraps fetch so a request the server answers with a capacity wait is sent again after each jittered
 * wait, unchanged, until it gets another answer or about three minutes pass; the last answer is
 * returned as is. A request is sent again with the same body and headers, so its idempotency key
 * still names the same attempt.
 */
export function fetchWaitingForCapacity(fetch: typeof globalThis.fetch, options: CapacityWaitOptions = {}): typeof globalThis.fetch {
  const sleep = options.sleep ?? abortableSleep;
  return async (input, init) => {
    const started = (options.now ?? Date.now)();
    const signal = options.signal ?? init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const send = () => fetch(input instanceof Request ? input.clone() : input, options.signal ? { ...init, signal: options.signal } : init);
    let response = await send();
    for (let wait = await nextWait(response, options, started); wait; wait = await nextWait(response, options, started)) {
      options.onCapacityWait?.(wait);
      await response.body?.cancel().catch(() => undefined);
      await sleep(wait.nextAttemptMs, signal ?? undefined);
      response = await send();
    }
    return response;
  };
}

/** The wait a capacity-wait answer asks for, or nothing once the answer is anything else or the time is spent. */
async function nextWait(response: Response, options: CapacityWaitOptions, started: number): Promise<CapacityWait | undefined> {
  const retryAfterMs = await capacityWaitOfResponse(response);
  if (retryAfterMs === undefined) return undefined;
  const nextAttemptMs = capacityWaitDelayMs(retryAfterMs, options.random);
  const waitedMs = (options.now ?? Date.now)() - started;
  return waitedMs + nextAttemptMs > CAPACITY_WAIT_BUDGET_MS ? undefined : { waitedMs, nextAttemptMs };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
