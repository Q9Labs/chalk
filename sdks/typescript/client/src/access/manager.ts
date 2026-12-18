import { Clock, Context, Data, Deferred, Effect, Layer, SynchronizedRef } from "effect";
import type { ParsedAccessGrant, ParticipantMediaCredential, ParticipantSyncCredential } from "./grant";
import type { ConnectionAccessReason, ConnectionAccessRequest } from "./context";
import { decodeBase64Url } from "./base64-url";
const DEFAULT_REFRESH_WINDOW_MS = 60000;
const ACCESS_PROVIDER_TIMEOUT_MS = 7000;
export class ConnectionAccessFailure extends Data.TaggedError("ConnectionAccessFailure")<{
  readonly code: "access.invalid" | "access.unavailable";
  readonly cause: unknown;
}> {}
class MediaReplacementPending extends Data.TaggedError("MediaReplacementPending")<{ readonly done: Deferred.Deferred<void, ConnectionAccessFailure> }> {}
export type ConnectionAccessEffectProvider = (request: ConnectionAccessRequest) => Effect.Effect<ParsedAccessGrant, ConnectionAccessFailure>;
export type AutomaticMediaReplacementListener = (access: ParsedAccessGrant) => void;
export type ConnectionAccessEffectService = {
  readonly current: Effect.Effect<ParsedAccessGrant | null>;
  readonly currentUnsafe: () => ParsedAccessGrant | null;
  readonly initialize: (reason?: "join" | "access_retry") => Effect.Effect<ParsedAccessGrant, ConnectionAccessFailure>;
  readonly ensureFresh: (reason?: ConnectionAccessReason) => Effect.Effect<ParsedAccessGrant, ConnectionAccessFailure>;
  readonly refresh: (reason: Exclude<ConnectionAccessReason, "join">, replaceMediaConnection: boolean) => Effect.Effect<ParsedAccessGrant, ConnectionAccessFailure>;
  readonly refreshAfterRejection: () => Effect.Effect<ParsedAccessGrant, ConnectionAccessFailure>;
  /** A join's own retry after its access was rejected; like `initialize`, it may open closed access. */
  readonly initializeAfterRejection: () => Effect.Effect<ParsedAccessGrant, ConnectionAccessFailure>;
  /**
   * Replaces the media binding the caller runs on: `observedConnectionId`, or the binding in place when it is left out.
   * When another caller already replaced it, the binding in place is returned with `created: false`, and the caller
   * that created it adopts it.
   */
  readonly replaceMedia: (observedConnectionId?: string) => Effect.Effect<{ readonly access: ParsedAccessGrant; readonly created: boolean }, ConnectionAccessFailure>;
  readonly getSyncToken: (reason?: ConnectionAccessReason) => Effect.Effect<ParticipantSyncCredential, ConnectionAccessFailure>;
  readonly getMediaToken: () => Effect.Effect<ParticipantMediaCredential, ConnectionAccessFailure>;
  readonly subscribeAutomaticMediaReplacement: (listener: AutomaticMediaReplacementListener) => Effect.Effect<() => void>;
  readonly requiresRefresh: Effect.Effect<boolean>;
  readonly millisecondsUntilRefresh: Effect.Effect<number | null>;
  readonly millisecondsUntilExpiry: Effect.Effect<number | null>;
  readonly holdMediaBinding: (binding: string) => Effect.Effect<Effect.Effect<void>>;
  readonly clear: Effect.Effect<void>;
};
export class ConnectionAccessService extends Context.Service<ConnectionAccessService, ConnectionAccessEffectService>()("@chalk/client/ConnectionAccess") {}
type AccessState = {
  readonly access: ParsedAccessGrant | null;
  /** When the grant's credentials lapse, on this device's clock. */
  readonly expiry: LocalExpiry | null;
  /** Only a join opens access. The host seats the person on every request, so a closed manager never asks it. */
  readonly open: boolean;
};
/**
 * A grant's `expiresAt` is the server's time, and a device clock can be minutes off it or change mid-call. Timed on a
 * slow clock, a refresh comes after the server has closed the call; on a fast one, a fresh grant looks expired. Each
 * credential says how long it lives (`exp - iat`), so its expiry is counted on the monotonic clock from when it was asked
 * for, which no wall-clock offset or step moves. That clock may stand still while the device sleeps, so the wall clock can
 * end a credential sooner, but only past both its lifetime and `expiresAt`: a slow clock that is corrected passes just one.
 */
type CredentialExpiry = { readonly wall: number; readonly monotonic: number };
type LocalExpiry = { readonly sync: CredentialExpiry; readonly media: CredentialExpiry };
type Now = { readonly wall: number; readonly monotonic: number };
const currentNow: Effect.Effect<Now> = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  return { wall: clock.currentTimeMillisUnsafe(), monotonic: Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n) };
});
type FetchResult = {
  readonly access: ParsedAccessGrant;
  readonly automaticMediaReplacement: boolean;
  readonly created: boolean;
};
type FetchInput = {
  readonly current: AccessState;
  readonly reason: ConnectionAccessReason;
  readonly replaceMediaConnection: boolean;
  readonly force: boolean;
  /** This request is a join's, which may open closed access. */
  readonly opens: boolean;
  readonly refreshWindowMs: number;
  /** The media binding the caller saw when it asked for a replacement. A binding that has changed since is already replaced. */
  readonly observedBinding: string | undefined;
  readonly replacementGate: () => Deferred.Deferred<void, ConnectionAccessFailure> | undefined;
};
/**
 * The sole R1 owner. SynchronizedRef keeps a refresh and its state commit
 * indivisible, while Clock keeps expiry decisions deterministic in tests.
 */
export const makeConnectionAccessLayer = (provider: ConnectionAccessEffectProvider, refreshWindowMs = DEFAULT_REFRESH_WINDOW_MS) =>
  Layer.effect(
    ConnectionAccessService,
    Effect.gen(function* () {
      const state = yield* SynchronizedRef.make<AccessState>({ access: null, expiry: null, open: false });
      const holds = new Map<string, { count: number; done: Deferred.Deferred<void, ConnectionAccessFailure> }>();
      const replacementGate = () => {
        const binding = SynchronizedRef.getUnsafe(state).access?.media.clientPayload.connectionId;
        return binding ? holds.get(binding)?.done : undefined;
      };
      const holdMediaBinding = (binding: string) =>
        Effect.gen(function* () {
          const hold = holds.get(binding) ?? { count: 0, done: yield* Deferred.make<void, ConnectionAccessFailure>() };
          hold.count++;
          holds.set(binding, hold);
          return Effect.gen(function* () {
            if (--hold.count !== 0) return;
            holds.delete(binding);
            yield* Deferred.succeed(hold.done, undefined);
          });
        });
      const automaticMediaReplacementListeners = new Set<AutomaticMediaReplacementListener>();
      const fetchResult = (reason: ConnectionAccessReason, replaceMediaConnection: boolean, force: boolean, observedBinding?: string, opens = false): Effect.Effect<FetchResult, ConnectionAccessFailure> =>
        SynchronizedRef.modifyEffect(state, (current) => fetchOpenAccessGrant(provider, { current, reason, replaceMediaConnection, force, opens, refreshWindowMs, observedBinding, replacementGate })).pipe(
          Effect.catchTag("MediaReplacementPending", ({ done }) =>
            Deferred.await(done).pipe(
              Effect.flatMap(() => fetchResult(reason, replaceMediaConnection, force, observedBinding, opens)),
              Effect.map((result) => ({ ...result, automaticMediaReplacement: false })),
            ),
          ),
          Effect.tap((result: FetchResult) => Effect.sync(() => notifyAutomaticMediaReplacement(automaticMediaReplacementListeners, result))),
        );
      const fetch = (reason: ConnectionAccessReason, replaceMediaConnection: boolean, force: boolean, opens = false) => fetchResult(reason, replaceMediaConnection, force, undefined, opens).pipe(Effect.map((result) => result.access));
      const initialize = (reason: "join" | "access_retry" = "join") =>
        fetch(reason, false, false, true).pipe(Effect.catchTag("ConnectionAccessFailure", (failure) => (failure.code === "access.invalid" && SynchronizedRef.getUnsafe(state).access === null ? fetch(reason, false, true, true) : Effect.fail(failure))));
      const millisecondsUntilRefresh = Effect.gen(function* () {
        const access = yield* SynchronizedRef.get(state);
        if (!access.expiry) return null;
        return millisecondsUntil(access.expiry, yield* currentNow, refreshWindowMs);
      });
      const millisecondsUntilExpiry = Effect.gen(function* () {
        const access = yield* SynchronizedRef.get(state);
        if (!access.expiry) return null;
        return millisecondsUntil(access.expiry, yield* currentNow, 0);
      });
      const ensureFresh = (reason: ConnectionAccessReason = "scheduled_refresh") => fetch(reason, false, false);
      return {
        current: SynchronizedRef.get(state).pipe(Effect.map((value) => value.access)),
        currentUnsafe: () => SynchronizedRef.getUnsafe(state).access,
        initialize,
        ensureFresh,
        refresh: (reason, replaceMediaConnection) => fetch(reason, replaceMediaConnection, true),
        refreshAfterRejection: () => fetch("access_retry", true, true),
        initializeAfterRejection: () => fetch("access_retry", true, true, true),
        replaceMedia: (observedConnectionId) => Effect.suspend(() => fetchResult("media_recovery", true, true, observedConnectionId ?? SynchronizedRef.getUnsafe(state).access?.media.clientPayload.connectionId)).pipe(Effect.map(({ access, created }) => ({ access, created }))),
        getSyncToken: (reason = "sync_recovery") => ensureFresh(reason).pipe(Effect.map((access) => access.sync.token)),
        getMediaToken: () => ensureFresh("scheduled_refresh").pipe(Effect.map((access) => access.media.token)),
        subscribeAutomaticMediaReplacement: (listener) =>
          Effect.sync(() => {
            automaticMediaReplacementListeners.add(listener);
            return () => automaticMediaReplacementListeners.delete(listener);
          }),
        requiresRefresh: millisecondsUntilRefresh.pipe(Effect.map((milliseconds) => milliseconds === null || milliseconds === 0)),
        millisecondsUntilRefresh,
        millisecondsUntilExpiry,
        holdMediaBinding,
        clear: Effect.gen(function* () {
          yield* SynchronizedRef.set(state, { access: null, expiry: null, open: false });
          for (const hold of holds.values()) yield* Deferred.fail(hold.done, new ConnectionAccessFailure({ code: "access.unavailable", cause: "Connection closed during media rejection classification" }));
          holds.clear();
        }),
      } satisfies ConnectionAccessEffectService;
    }),
  );
export const makeFakeConnectionAccessLayer = makeConnectionAccessLayer;
/** Only a join opens access: the host seats the person on every request, so closed access never asks it. */
function fetchOpenAccessGrant(provider: ConnectionAccessEffectProvider, input: FetchInput) {
  if (input.current.open || input.opens) return fetchAccessGrant(provider, input);
  return Effect.fail(new ConnectionAccessFailure({ code: "access.unavailable", cause: new Error("Access is closed until the next join") }));
}
function fetchAccessGrant(provider: ConnectionAccessEffectProvider, input: FetchInput) {
  return Effect.gen(function* () {
    const now = yield* currentNow;
    const currentAccess = input.current.access;
    if (canReuseAccess(input, now) && currentAccess) {
      return [unchanged(currentAccess), input.current] as const;
    }
    if (currentAccess && replacedSinceObserved(input, currentAccess)) return [unchanged(currentAccess), input.current] as const;
    const gate = input.replacementGate();
    const shouldReplaceMediaConnection = mediaReplacementRequested(input, now, Boolean(gate));
    if (shouldReplaceMediaConnection && gate) return yield* Effect.fail(new MediaReplacementPending({ done: gate }));
    const next = yield* provider(connectionAccessRequest(input, shouldReplaceMediaConnection)).pipe(
      Effect.timeout(ACCESS_PROVIDER_TIMEOUT_MS),
      Effect.mapError((cause) => (cause instanceof ConnectionAccessFailure ? cause : new ConnectionAccessFailure({ code: "access.unavailable", cause }))),
    );
    const expiry = yield* Effect.try({
      try: () => {
        const expiry = localExpiry(next, now);
        validateFetchedAccess(currentAccess, next, shouldReplaceMediaConnection, remainingGrantMs(expiry, now));
        validateHeldBinding(input, next);
        return expiry;
      },
      catch: (cause) => new ConnectionAccessFailure({ code: "access.invalid", cause }),
    });
    return [
      { access: next, automaticMediaReplacement: currentAccess !== null && !input.replaceMediaConnection && !hasSameMediaConnection(currentAccess, next), created: true },
      { access: next, expiry, open: true },
    ] as const;
  });
}
// Callers queue on the state, so one that asked to replace a binding another has since replaced would replace the new one.
function replacedSinceObserved(input: FetchInput, current: ParsedAccessGrant): boolean {
  return input.observedBinding !== undefined && current.media.clientPayload.connectionId !== input.observedBinding;
}
function unchanged(access: ParsedAccessGrant): FetchResult {
  return { access, automaticMediaReplacement: false, created: false };
}
function connectionAccessRequest(input: FetchInput, replaceMediaConnection: boolean): Readonly<ConnectionAccessRequest> {
  return Object.freeze({
    reason: input.reason,
    replaceMediaConnection,
    ...(input.current.access
      ? {
          currentMediaToken: input.current.access.media.token,
          expectedParticipantGeneration: input.current.access.subject.participantGeneration,
          ...(replaceMediaConnection && input.reason !== "access_retry" ? { expectedMediaConnectionId: input.current.access.media.clientPayload.connectionId } : {}),
        }
      : {}),
  });
}
function validateFetchedAccess(previous: ParsedAccessGrant | null, next: ParsedAccessGrant, replaceMediaConnection: boolean, remaining: number): void {
  if (remaining <= 0) throw new TypeError("Access grant is expired");
  if (previous) validateRefresh(previous, next, replaceMediaConnection);
}
function notifyAutomaticMediaReplacement(listeners: ReadonlySet<AutomaticMediaReplacementListener>, result: FetchResult): void {
  if (!result.automaticMediaReplacement) return;
  for (const listener of listeners) {
    try {
      listener(result.access);
    } catch {
      // Observers cannot roll back a committed access replacement.
    }
  }
}
function millisecondsUntil(expiry: LocalExpiry, now: Now, refreshWindowMs: number): number {
  return Math.max(0, remainingGrantMs(expiry, now) - refreshWindowMs);
}
/** How long the whole grant still holds: until the first of its two credentials lapses. */
function remainingGrantMs(expiry: LocalExpiry, now: Now): number {
  return Math.min(remainingMs(expiry.sync, now), remainingMs(expiry.media, now));
}
function remainingMs(expiry: CredentialExpiry, now: Now): number {
  return Math.min(expiry.wall - now.wall, expiry.monotonic - now.monotonic);
}
// `requestedAt` is before the provider was asked, so the server minted the credential no earlier than it.
function localExpiry(access: ParsedAccessGrant, requestedAt: Now): LocalExpiry {
  const expiry = (credential: { readonly token: string; readonly expiresAt: string }): CredentialExpiry => {
    const serverExpiry = expiresAt(credential.expiresAt);
    const lifetime = credentialLifetimeMs(credential.token);
    // A credential that does not say its lifetime can only be timed against the server's expiry.
    if (lifetime === null) return { wall: serverExpiry, monotonic: Number.POSITIVE_INFINITY };
    return { wall: Math.max(serverExpiry, requestedAt.wall + lifetime), monotonic: requestedAt.monotonic + lifetime };
  };
  return { sync: expiry(access.sync), media: expiry(access.media) };
}
function credentialLifetimeMs(token: string): number | null {
  const claims = tokenClaims(token);
  const issuedAt = finiteNumber(claims?.["iat"]);
  const expires = finiteNumber(claims?.["exp"]);
  return issuedAt !== null && expires !== null && expires > issuedAt ? (expires - issuedAt) * 1000 : null;
}
function tokenClaims(token: string): Readonly<Record<string, unknown>> | null {
  try {
    const claims: unknown = JSON.parse(decodeBase64Url(token.split(".")[1] ?? ""));
    return typeof claims === "object" && claims !== null ? (claims as Readonly<Record<string, unknown>>) : null;
  } catch {
    return null;
  }
}
function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function validateRefresh(previous: ParsedAccessGrant, next: ParsedAccessGrant, replaceMediaConnection: boolean): void {
  if (!hasSameSubject(previous, next)) throw new TypeError("Access grant refresh changed its subject");
  if (replaceMediaConnection && hasSameMediaConnection(previous, next)) throw new TypeError("Access grant replacement did not change its media binding");
}
function hasSameMediaConnection(previous: ParsedAccessGrant, next: ParsedAccessGrant): boolean {
  return previous.media.provider === next.media.provider && previous.media.clientPayload.connectionId === next.media.clientPayload.connectionId;
}
function hasSameSubject(previous: ParsedAccessGrant, next: ParsedAccessGrant): boolean {
  const left = previous.subject;
  const right = next.subject;
  return left.tenantId === right.tenantId && left.spaceId === right.spaceId && left.episodeId === right.episodeId && left.participantId === right.participantId && left.participantGeneration === right.participantGeneration;
}
function expiresAt(value: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError("Access grant expiration is invalid");
  return timestamp;
}

function canReuseAccess(input: FetchInput, now: Now): boolean {
  return !input.force && input.current.access !== null && input.current.expiry !== null && millisecondsUntil(input.current.expiry, now, input.refreshWindowMs) > 0;
}

// A client without a grant holds no media connection. Its first grant must open one of its own: resuming the
// Participant's current one would share an SFU session with another page, such as one iOS Safari keeps in bfcache.
function mediaReplacementRequested(input: FetchInput, now: Now, held: boolean): boolean {
  const expiry = input.current.expiry;
  return input.replaceMediaConnection || input.current.access === null || expiry === null || (remainingMs(expiry.media, now) <= 0 && !held);
}

function validateHeldBinding(input: FetchInput, next: ParsedAccessGrant): void {
  const previous = input.current.access;
  if (input.replacementGate() && previous && !hasSameMediaConnection(previous, next)) throw new TypeError("Cannot replace a rejected media binding before classification");
}
