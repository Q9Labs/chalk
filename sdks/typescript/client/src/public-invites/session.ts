import { parseParsedAccessGrant, type AccessGrant } from "../access/grant.js";
import type { ConnectionAccessRequest } from "../connection/dependencies.js";
import { reloadRejoinAccess, resumeReloadRejoin, type ReloadRejoinMarker } from "../space-client/reload-rejoin.js";
import type { GetAccess } from "../space-client/types.js";
import { isTerminalArrivalError } from "./entrance.js";
import type { ChalkPublicClient, PublicLeaveOptions, PublicSpaceArrival } from "./types.js";

/**
 * How long the first grant may wait for the join. The client counts a grant's lifetime from when it asks for it, so one
 * that waited longer, such as behind a permission prompt, would run out before its refresh.
 */
const FIRST_GRANT_HOLD_MS = 30_000;

/** What an admitted arrival holds: its handle and the first grant. */
export type AdmittedArrival = { readonly arrivalHandle: string; readonly access: AccessGrant };

export type PublicSpaceSessionOptions = {
  /** Sent with every refresh and leave. Only the React Native runtime uses it. */
  readonly guestCredential?: string;
  /** Called after each refresh finishes, so an app can record it. */
  readonly onRefresh?: (outcome: "succeeded" | "failed") => void;
};

/**
 * The access an admitted public arrival holds for one Space. It hands `SpaceClient` the first grant,
 * trades the media token for a fresh grant whenever the client asks, and gives the arrival back once.
 */
export type PublicSpaceSession = {
  readonly getAccess: GetAccess;
  readonly connectionAccess: (request?: ConnectionAccessRequest) => Promise<AccessGrant>;
  /** Called after each refresh. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly mediaProof: () => string;
  /** Epoch milliseconds at which the current media token expires. */
  readonly mediaExpiresAt: () => number;
  readonly reloadMarker: () => Pick<ReloadRejoinMarker, "episodeId" | "participantId" | "participantGeneration" | "mediaProof" | "arrivalHandle" | "tenantId">;
  /** Gives the arrival back. Calls that overlap share one request, a call after it succeeded does nothing, and a failed leave can be tried again. An arrival the server already dropped counts as left. */
  readonly leave: (options?: PublicLeaveOptions) => Promise<void>;
};

/**
 * What a refresh needs from the client's request. The media token it names is the binding the server checks,
 * since the public refresh endpoint has no separate expected-binding field.
 */
type SessionAccessRequest = Pick<ConnectionAccessRequest, "reason" | "replaceMediaConnection"> & { readonly currentMediaToken?: string | undefined; readonly signal?: AbortSignal | undefined };

export function createPublicSpaceSession(client: ChalkPublicClient, { arrivalHandle, access: first }: AdmittedArrival, options: PublicSpaceSessionOptions = {}): PublicSpaceSession {
  const reference = { arrivalHandle, guestCredential: options.guestCredential };
  const listeners = new Set<() => void>();
  let current = first;
  let mediaProof: string = parseParsedAccessGrant(first).media.token;
  const receivedAt = performance.now();
  let initial = true;
  let left = false;
  let leaving: Promise<void> | undefined;

  const refresh = async (request?: SessionAccessRequest): Promise<AccessGrant> => {
    mediaProof = request?.currentMediaToken ?? mediaProof;
    try {
      current = await client.refreshSpacePublicInviteAccess({ ...reference, mediaProof, replaceMediaConnection: request?.replaceMediaConnection, signal: request?.signal });
    } catch (cause) {
      options.onRefresh?.("failed");
      throw cause;
    }
    options.onRefresh?.("succeeded");
    mediaProof = parseParsedAccessGrant(current).media.token;
    listeners.forEach((listener) => listener());
    return current;
  };

  const connectionAccess = async (request?: SessionAccessRequest): Promise<AccessGrant> => {
    if (left) throw new Error("This Space access has been released.");
    if (initial && (!request || request.reason === "join")) {
      initial = false;
      if (performance.now() - receivedAt <= FIRST_GRANT_HOLD_MS) return current;
    }
    return refresh(request);
  };

  return {
    connectionAccess,
    getAccess: ({ reason, replaceMediaConnection, currentMediaToken, signal }) => connectionAccess({ reason: reason === "join" ? "join" : reason === "refresh" ? "scheduled_refresh" : "access_retry", replaceMediaConnection, currentMediaToken, signal }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mediaProof: () => mediaProof,
    mediaExpiresAt: () => Date.parse(parseParsedAccessGrant(current).media.expiresAt),
    reloadMarker: () => ({ ...reloadRejoinAccess(current), arrivalHandle }),
    leave: (leaveOptions) => {
      if (left) return Promise.resolve();
      leaving ??= client.leaveSpacePublicInviteArrival(reference, leaveOptions).then(
        () => {
          left = true;
        },
        (cause: unknown) => {
          leaving = undefined;
          if (!isTerminalArrivalError(cause)) throw cause;
          left = true;
        },
      );
      return leaving;
    },
  };
}

/** Rebuilds the session of a reloaded tab from its marker, and refuses an arrival that is no longer admitted to `expectedSlug`. */
export async function resumePublicSpaceSession(client: ChalkPublicClient, marker: ReloadRejoinMarker, expectedSlug?: string): Promise<{ readonly session: PublicSpaceSession; readonly arrival: PublicSpaceArrival }> {
  if (!marker.arrivalHandle) throw new Error("This Space is unavailable.");
  const reference = { arrivalHandle: marker.arrivalHandle };
  const arrival = await client.getSpacePublicInviteArrival(reference);
  if (arrival.state !== "admitted" || (expectedSlug !== undefined && arrival.space?.slug !== expectedSlug)) throw new Error("This Space is unavailable.");
  const access = await resumeReloadRejoin(marker, () => client.refreshSpacePublicInviteAccess({ ...reference, mediaProof: marker.mediaProof, replaceMediaConnection: true }));
  return { session: createPublicSpaceSession(client, { arrivalHandle: marker.arrivalHandle, access }), arrival };
}
