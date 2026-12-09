/** The API error code for a call asked to wait while room for it starts. */
export const CAPACITY_WAIT_CODE = "media.capacity_wait";
/** How long a call waits for room in all before it reports that the call could not start. */
export const CAPACITY_WAIT_BUDGET_MS = 180_000;
/** The wait when the server names none. */
const DEFAULT_WAIT_MS = 15_000;
/** The longest single wait, so a call learns soon after room appears. */
const LONGEST_WAIT_MS = 30_000;

/** A call the server asked to wait while room for it starts. `retryAfterMs` is the wait the server named. */
export class CapacityWaitError extends Error {
  readonly code = CAPACITY_WAIT_CODE;
  constructor(readonly retryAfterMs: number = DEFAULT_WAIT_MS) {
    super("Room for this call is starting.");
    this.name = "CapacityWaitError";
  }
}

/** Where a call stands while it waits for room: how long it has waited and how long until it asks again. */
export type CapacityWait = { readonly waitedMs: number; readonly nextAttemptMs: number };

/** Reads a `Retry-After` header in seconds; a missing or invalid one means the default wait. */
export function retryAfterHeaderMs(header: string | null | undefined): number {
  const seconds = Number(header ?? "");
  if (!header || !Number.isFinite(seconds) || seconds <= 0) return DEFAULT_WAIT_MS;
  return seconds * 1000;
}

/**
 * How long to wait before asking again: the server's wait spread by ±20% so a crowd that was
 * refused together does not come back together, and never more than 30 seconds.
 */
export function capacityWaitDelayMs(retryAfterMs: number, random: () => number = Math.random): number {
  return Math.min(LONGEST_WAIT_MS, Math.max(1000, Math.round(retryAfterMs * (0.8 + 0.4 * random()))));
}

/** The capacity wait a failed answer asks for, if it is one. */
export async function capacityWaitOfResponse(response: Response): Promise<CapacityWaitError | undefined> {
  if (response.status !== 503) return undefined;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  return errorCodeOf(body) === CAPACITY_WAIT_CODE ? new CapacityWaitError(retryAfterHeaderMs(response.headers.get("retry-after"))) : undefined;
}

/** The capacity wait an error carries: a CapacityWaitError, or any error whose API code is `media.capacity_wait`. */
export function capacityWaitOf(cause: unknown): CapacityWaitError | undefined {
  if (cause instanceof CapacityWaitError) return cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  if (errorCodeOf(cause) !== CAPACITY_WAIT_CODE && !("code" in cause && cause.code === CAPACITY_WAIT_CODE)) return undefined;
  return new CapacityWaitError("retryAfterMs" in cause && typeof cause.retryAfterMs === "number" ? cause.retryAfterMs : undefined);
}

function errorCodeOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("error" in value)) return undefined;
  const error: unknown = value.error;
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export type CapacityWaitOptions = {
  /** Called before each wait, so the caller can show that the call is getting ready. */
  readonly onCapacityWait?: (wait: CapacityWait) => void;
  /** @internal Deterministic time for tests. */
  readonly now?: () => number;
  /** @internal Deterministic jitter for tests. */
  readonly random?: () => number;
  /** @internal Deterministic waiting for tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * Wraps fetch so a request the server answers with a capacity wait is sent again after the wait,
 * unchanged, until it gets another answer or about three minutes pass; the last answer is returned
 * as is. A request is sent again with the same body and headers, so its idempotency key still
 * names the same attempt.
 */
export function fetchWaitingForCapacity(fetch: typeof globalThis.fetch, options: CapacityWaitOptions = {}): typeof globalThis.fetch {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  return async (input, init) => {
    const started = now();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    for (;;) {
      const response = await fetch(input instanceof Request ? input.clone() : input, init);
      const wait = await capacityWaitOfResponse(response);
      if (!wait) return response;
      const nextAttemptMs = capacityWaitDelayMs(wait.retryAfterMs, options.random);
      const waitedMs = now() - started;
      if (waitedMs + nextAttemptMs > CAPACITY_WAIT_BUDGET_MS) return response;
      options.onCapacityWait?.({ waitedMs, nextAttemptMs });
      await response.body?.cancel().catch(() => undefined);
      await sleep(nextAttemptMs, signal ?? undefined);
    }
  };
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
