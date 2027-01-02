import type { SFUError } from "./types";

/** The seat's role may not receive others' media. Its credential and its own tracks stay good, so nothing is retried or ended. */
export function roleRefused(error: SFUError): boolean {
  return error.options.refusalCode === "participant.capability_denied";
}
