import { ConnectionAccessFailure } from "../access/manager";
import { SFUError } from "../media";
import { roleRefused } from "../media/role-refused";
import type { ConnectionLifecycleFailure } from "./lifecycle-failure";
import { arrivalErrorCode } from "../public-invites/entrance.js";
import { ConnectionError } from "./types";

/** The access itself was refused, by the host or because another tab or device took the seat. */
export function accessRejected(cause: unknown): boolean {
  return cause instanceof ConnectionError ? cause.code === "invalid_access" : typeof cause === "object" && cause !== null && "code" in cause && (cause.code === "access.invalid" || cause.code === "participant.connection_superseded");
}

/** The media API refused the credential. A role that may not receive others is no such refusal: the seat keeps its call. */
export function sfuAccessRejected(cause: unknown): boolean {
  return cause instanceof SFUError && (cause.options.status === 401 || cause.options.status === 403) && !roleRefused(cause);
}

/**
 * New access may let a failed join in: the access it had was refused, or the SFU no longer has the session it names, because nobody
 * connected in time or another page with the same seat took it first.
 */
export function joinNeedsNewAccess({ code, cause }: ConnectionLifecycleFailure): boolean {
  if (code === "invalid_access") return !sfuAccessRejected(cause);
  return cause instanceof SFUError && cause.code === "signaling_failed" && (cause.options.status === 404 || cause.options.status === 410);
}

/** A media call was refused: the API refused the credential, or the refresh that followed found the access invalid (the Episode is over). */
export function mediaAccessRejected(cause: unknown): boolean {
  return sfuAccessRejected(cause) || (cause instanceof ConnectionAccessFailure && cause.code === "access.invalid");
}

/** A public guest's refresh was answered `episode.not_active`. */
export function episodeNoLongerActive(cause: unknown): boolean {
  return arrivalErrorCode(cause) === "episode.not_active";
}
