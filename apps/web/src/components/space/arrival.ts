import { canonicalSpaceInviteLink, consumeReloadRejoin, DEFAULT_INVITE_ORIGIN, entranceStep, readReloadRejoin, verifiedSpaceInviteLink, type ChalkPublicClient, type PublicSpaceArrival, type ReloadRejoinMarker } from "@q9labsai/chalk-client";
import { admitPublicSpace, resumePublicSpace } from "../../lib/chalk-access";
import type { ArrivalOutcome, JoinedSpace, WaitingArrival } from "./entrance-machine";
import { declinedFailure, entryFailure, neutralSpaceError, resumeFailure } from "./entry-failure";

/** Reads the reload marker a route may resume, when storage allows it. */
export function readInitialReloadMarker(routeKey: string | undefined): ReloadRejoinMarker | null {
  if (!routeKey) return null;
  try {
    const marker = readReloadRejoin(globalThis.sessionStorage, routeKey);
    return marker?.arrivalHandle ? marker : null;
  } catch {
    return null; // Storage may be disabled; manual entry remains available.
  }
}

/** What asking to enter a Space returned: the server's answer and the link that now names the Space. */
export type ArrivedSpace = {
  readonly arrival: PublicSpaceArrival;
  readonly canonicalSlug: string;
  readonly inviteLink: string;
  readonly spaceName?: string;
};

// One Start call or Join is one request key until it is answered, so a double press or a retry after a lost answer reaches the same Space, and the host gets one request.
let asked: { readonly what: string; readonly key: string } | undefined;
function requestKey(what: string): string {
  if (asked?.what !== what) asked = { what, key: globalThis.crypto.randomUUID().replaceAll("-", "") };
  return asked.key;
}

/**
 * Joins the Space an invite token names, or creates a new public Space when the visitor has no token. While room for
 * the call starts, the SDK waits and asks again, and `onCapacityWait` hears each wait.
 */
export async function arriveAtSpace(client: ChalkPublicClient, options: { readonly displayName: string; readonly slug: string | undefined; readonly inviteToken: string | undefined; readonly onCapacityWait?: () => void; readonly signal?: AbortSignal }): Promise<ArrivedSpace> {
  const origin = globalThis.location?.origin ?? DEFAULT_INVITE_ORIGIN;
  if (options.inviteToken) {
    const idempotencyKey = requestKey(JSON.stringify([options.displayName, options.inviteToken]));
    const arrival = await client.arrive({ spaceInviteToken: options.inviteToken, displayName: options.displayName }, { idempotencyKey, onCapacityWait: options.onCapacityWait, signal: options.signal }).catch((cause: unknown) => {
      if (!entryFailure(cause).unreachable) asked = undefined;
      throw cause;
    });
    asked = undefined;
    const canonicalSlug = arrival.space?.slug ?? options.slug;
    if (!canonicalSlug) throw new Error(neutralSpaceError);
    return { arrival, canonicalSlug, inviteLink: canonicalSpaceInviteLink(origin, canonicalSlug, options.inviteToken), spaceName: arrival.space?.name };
  }
  const created = await client.create({ displayName: options.displayName }, { idempotencyKey: requestKey(options.displayName), onCapacityWait: options.onCapacityWait, signal: options.signal });
  asked = undefined;
  return { arrival: created.arrival, canonicalSlug: created.space.slug, inviteLink: verifiedSpaceInviteLink(origin, created.space.slug, created.invite_link), spaceName: created.space.name };
}

/**
 * Arrives, then moves the page to the Space's link, unless the entrance stopped wanting this arrival while it waited
 * for room (the visitor went back or started again): that arrival is given back and nothing moves.
 */
export async function arriveForEntrance(client: ChalkPublicClient, options: Parameters<typeof arriveAtSpace>[1], navigate: (canonicalSlug: string, inviteLink: string) => Promise<void> | void, wanted: () => boolean): Promise<ArrivedSpace | undefined> {
  const arrived = await arriveAtSpace(client, options);
  if (wanted()) {
    try {
      await navigate(arrived.canonicalSlug, arrived.inviteLink);
    } catch (cause) {
      await leaveArrival(client, arrived.arrival);
      throw cause;
    }
    if (wanted()) return arrived;
  }
  await leaveArrival(client, arrived.arrival);
  return undefined;
}

/** What the page says while an arrival is on its way, and while it waits for room for the call to start. */
export function arrivingCopy(callName: string | undefined, waitingForRoom: boolean): { readonly message: string; readonly detail?: string } {
  return waitingForRoom ? { message: "Getting your call ready…", detail: "This usually takes under a minute." } : { message: `Joining ${callName ?? "the call"}…` };
}

/** Resumes the admission a reload marker belongs to. */
async function resumedAdmissionOutcome(client: ChalkPublicClient, marker: ReloadRejoinMarker, expectedSlug: string | undefined): Promise<ArrivalOutcome> {
  const admission = await resumePublicSpace(client, marker, expectedSlug);
  return { type: "admitted", joined: { ...admission, spaceName: admission.arrival.space?.name } };
}

export async function leaveArrival(client: ChalkPublicClient, arrival: PublicSpaceArrival): Promise<void> {
  if (arrival.arrival_handle) await client.leave({ arrivalHandle: arrival.arrival_handle });
}

/** A visitor who was let in without access asks the same invite again with the same handle, which returns the access. */
export async function reArrive(client: ChalkPublicClient, arrivalHandle: string, displayName: string, inviteToken: string | undefined): Promise<PublicSpaceArrival> {
  if (!inviteToken) throw new Error(neutralSpaceError);
  return client.arrive({ spaceInviteToken: inviteToken, displayName: displayName.trim() }, { arrivalHandle });
}

/**
 * Goes back in with the admission of a visitor who lost the network before the call opened, so the host does not have to
 * let them in twice. Answers false once the server no longer honours it, and keeps it while nothing answers.
 */
export async function returnToAdmission(kept: { current: JoinedSpace | undefined }, settle: (outcome: ArrivalOutcome) => void): Promise<boolean> {
  const joined = kept.current;
  if (!joined) return false;
  try {
    await joined.session.connectionAccess({ reason: "access_retry", replaceMediaConnection: true });
  } catch (cause) {
    if (entryFailure(cause).unreachable) throw cause;
    kept.current = undefined;
    await joined.session.leave().catch(() => undefined);
    return false;
  }
  kept.current = undefined;
  settle({ type: "admitted", joined });
  return true;
}

/** Turns the server's answer about an arrival into what the entrance does next. */
export async function arrivalEvent(client: ChalkPublicClient, arrival: PublicSpaceArrival, link: Pick<ArrivedSpace, "inviteLink" | "spaceName">, again: (arrivalHandle: string) => Promise<PublicSpaceArrival>): Promise<ArrivalOutcome> {
  const step = entranceStep(arrival);
  switch (step.state) {
    case "declined":
      return { type: "failed", failure: declinedFailure(step.reason) };
    case "pending": {
      const waiting: WaitingArrival = { arrival, ...link };
      return { type: "waitingForHost", waiting };
    }
    case "admitted":
      return { type: "admitted", joined: { ...admitPublicSpace(client, arrival), ...link } };
    case "admitted_without_access": {
      if (!arrival.arrival_handle) throw new Error("This Space is not ready yet.");
      return { type: "admitted", joined: { ...admitPublicSpace(client, await again(arrival.arrival_handle)), ...link } };
    }
  }
}

/** Starts the admission resume a reload marker allows at most once. */
export function resumeReloadAdmission(options: {
  readonly storage: () => Pick<Storage, "getItem" | "removeItem">;
  readonly client: ChalkPublicClient;
  readonly marker: ReloadRejoinMarker | null;
  readonly expectedSlug: string | undefined;
  readonly attempted: { current: boolean };
  readonly attempt: number;
  readonly settle: (attempt: number, outcome: ArrivalOutcome) => void;
}): boolean {
  if (options.attempted.current || !options.marker) return false;
  let marker: ReloadRejoinMarker | null;
  try {
    marker = consumeReloadRejoin(options.storage(), options.marker.space);
  } catch {
    return false; // Storage may be denied; the join can still ask for a fresh admission.
  }
  if (!marker) return false;
  options.attempted.current = true;
  resumedAdmissionOutcome(options.client, options.marker, options.expectedSlug).then(
    (outcome) => options.settle(options.attempt, outcome),
    (cause: unknown) => options.settle(options.attempt, { type: "failed", failure: resumeFailure(cause) }),
  );
  return true;
}
