import { ProviderError, providerFailureKind } from "./errors.js";
import type { ProviderPolicy, ProviderRequest, ProviderResult, TranscriptionProvider } from "./provider-types.js";

// Refusals for credit or rate limit say nothing about the chunk, so the API defers them without spending an attempt.
const QUOTA_STATUSES: ReadonlySet<number | undefined> = new Set([402, 429]);

export class InvocationCircuit {
  private failures = 0;
  private openedUntil = 0;
  // The provider status that work the open circuit turns away is reported under. Chunks run in parallel, so a quota refusal holds until a request succeeds: a 503 that arrives late must not make the next chunk spend an attempt.
  private lastStatus: number | undefined;
  // When the provider said it may be asked again, so work the open circuit turns away waits as long as the chunk that was refused.
  private retryAt = 0;

  constructor(
    private readonly threshold: number,
    private readonly cooldownMs: number,
  ) {}

  isOpen(now = Date.now()): boolean {
    return this.openedUntil > now;
  }

  recordFailure(now = Date.now(), status?: number, retryAfterMs = 0): void {
    this.failures += 1;
    this.retryAt = Math.max(this.retryAt, now + retryAfterMs);
    if (QUOTA_STATUSES.has(status) || !QUOTA_STATUSES.has(this.lastStatus)) this.lastStatus = status;
    if (this.failures >= this.threshold) this.openedUntil = now + this.cooldownMs;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedUntil = 0;
    this.lastStatus = undefined;
    this.retryAt = 0;
  }

  openError(now = Date.now()): ProviderError {
    return new ProviderError("transcription provider circuit is open", "retryable", {
      ...(this.lastStatus === undefined ? {} : { status: this.lastStatus }),
      ...(this.retryAt > now ? { retryAfterMs: this.retryAt - now } : {}),
    });
  }
}

export interface RetryRuntime {
  sleep(ms: number): Promise<void>;
  random(): number;
  now(): number;
}

export async function transcribeWithRetry(options: { provider: TranscriptionProvider; request: ProviderRequest; policy: ProviderPolicy; circuit: InvocationCircuit; runtime?: Partial<RetryRuntime> }): Promise<{ result: ProviderResult; providerAttempts: number }> {
  const { provider, request, policy, circuit } = options;
  const runtime: RetryRuntime = {
    sleep: options.runtime?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    random: options.runtime?.random ?? Math.random,
    now: options.runtime?.now ?? Date.now,
  };
  if (circuit.isOpen(runtime.now())) throw circuit.openError(runtime.now());
  for (let retry = 0; ; retry += 1) {
    try {
      const result = await provider.transcribe(request);
      if (result.segments.length === 0 && result.text.trim().length > 0) throw new ProviderError("provider returned no timings", "schema");
      circuit.recordSuccess();
      return { result, providerAttempts: retry + 1 };
    } catch (error) {
      const asked = error instanceof ProviderError ? (error.retryAfterMs ?? 0) : 0;
      circuit.recordFailure(runtime.now(), error instanceof ProviderError ? error.status : undefined, asked);
      const kind = providerFailureKind(error);
      // A wait longer than our own longest backoff belongs in the queue, not in an invocation that is billed while it sleeps.
      const canRetry = (kind === "retryable" || kind === "timeout") && retry < policy.maxRetries && asked <= policy.retryMaxDelayMs && !circuit.isOpen(runtime.now());
      if (!canRetry) throw error;
      await runtime.sleep(Math.max(asked, backoff(policy, retry, runtime.random())));
    }
  }
}

function backoff(policy: ProviderPolicy, retry: number, random: number): number {
  const exponential = Math.min(policy.retryMaxDelayMs, policy.retryBaseDelayMs * 2 ** retry);
  const jitter = Math.max(0, Math.min(1, random));
  return Math.round(exponential * (0.5 + jitter * 0.5));
}
