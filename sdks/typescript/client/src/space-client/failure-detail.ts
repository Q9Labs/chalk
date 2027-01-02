import type { ClientFailure, ErrorCode } from "./types";

const DEFAULT_FAILURE_DETAIL = "Something went wrong while joining. Try again.";
const OUR_SIDE_MEDIA_DETAIL = "Something on our side failed while connecting audio and video. Try again in a moment.";
const ICE_BLOCKED_DETAIL = "Your network or VPN is blocking the call connection. Turn off the VPN or try another network, then join again.";
const FAILURE_DETAILS: Readonly<Partial<Record<ErrorCode, string>>> = {
  "access.invalid": "Access to this call was rejected. Refresh the page and try again.",
  "access.unavailable": "Couldn’t get access to the call. Try again.",
  "episode.participant_limit_reached": "There’s no room for anyone else right now. Ask the host to make room, then try again.",
  "connection.sync_start_failed": "Couldn’t reach the call service. Try again.",
  "connection.sync_hello_timeout": "The call service did not respond in time. Try again.",
  "connection.sync_recovery_exhausted": "You’re disconnected from the call. Rejoin to continue.",
  "connection.media_start_failed": "Audio and video could not connect. Your network may block calls. Try again, or switch networks.",
  "connection.media_recovery_exhausted": "Audio and video could not reconnect. Check your network, then try again.",
  "environment.unsupported": "This device cannot start the call. Use an up-to-date browser over HTTPS, or update the app.",
};

/** Safe, actionable failure copy shared by web and native call screens. */
export function getConnectionFailureDetail({ code, sync, mediaHttpStatus, mediaIceFailure }: { readonly code?: ErrorCode; readonly sync?: ClientFailure["sync"]; readonly mediaHttpStatus?: number; readonly mediaIceFailure?: true }): string {
  if (mediaIceFailure) return ICE_BLOCKED_DETAIL;
  if (code === "connection.media_start_failed" && mediaHttpStatus !== undefined) return OUR_SIDE_MEDIA_DETAIL;
  if (sync?.stage === "upgrade") return sync.closeCode !== null ? "The connection closed before the call service could be reached. Try again." : "A connection to the call service could not be opened. Try again.";
  return (code && FAILURE_DETAILS[code]) ?? DEFAULT_FAILURE_DETAIL;
}

const RECORDING_FAILURE_DETAILS: Readonly<Record<string, string>> = {
  recording_capture_unsupported: "Recording isn’t available in this call yet.",
};

/** What to tell people when the Recording failed, shared by web and native call screens. */
export function getRecordingFailureDetail(failureCode: string | null): string {
  return (failureCode && RECORDING_FAILURE_DETAILS[failureCode]) ?? "Recording failed. Try again.";
}
