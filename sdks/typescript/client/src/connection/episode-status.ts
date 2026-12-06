import { Effect } from "effect";
import type { ParsedAccessGrant } from "../access/grant";
import type { ConnectionDependencies } from "./dependencies";

export class EpisodeStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number = 0,
  ) {
    super(`Episode status unavailable: HTTP ${status}`);
  }
}
export function episodeStatusRetryDelay(attempt: number, error: unknown): number {
  const retryAfterMs = error instanceof EpisodeStatusError ? error.retryAfterMs : 0;
  const ceiling = Math.min(1000 * 2 ** Math.min(attempt, 5), 10000);
  return Math.max(retryAfterMs, ceiling * (0.5 + Math.random() * 0.5));
}
export function retryAfterMilliseconds(value: string | null, now: number): number {
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}
export function statusIsEnded(status: string | null): boolean {
  return status === "ending" || status === "ended";
}
export function statusCredentialsRejected(error: unknown): error is EpisodeStatusError {
  return error instanceof EpisodeStatusError && (error.status === 401 || error.status === 403);
}
export function readEpisodeStatus(read: ConnectionDependencies["getEpisodeStatus"], grant: ParsedAccessGrant, rejectedToken: string | null) {
  if (grant.media.token === rejectedToken) return Effect.succeed({ status: null, cause: null });
  return Effect.tryPromise({
    try: (signal) => (read ? read(grant, signal) : Promise.reject(new Error("Episode status lookup unavailable"))),
    catch: (cause) => cause,
  }).pipe(Effect.timeout(3000), Effect.match({ onSuccess: (status) => ({ status, cause: null }), onFailure: (cause) => ({ status: null, cause }) }));
}
/** Whether the Episode is over, from what the client already knows or one bounded status read. A read that fails (the network is down) answers false. */
export function episodeEndedNow(known: () => boolean, grant: ParsedAccessGrant | null, read: ConnectionDependencies["getEpisodeStatus"]): Effect.Effect<boolean> {
  if (known() || !grant) return Effect.sync(known);
  return readEpisodeStatus(read, grant, null).pipe(Effect.map((result) => known() || statusIsEnded(result.status)));
}
