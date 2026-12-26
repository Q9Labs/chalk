import { documentPictureInPictureTracks } from "./document-picture-in-picture";
import { requireDescription, waitFor } from "./tracks";
import { CONNECTION_CEILING_MS, CONNECTION_TIMEOUT_MS } from "./sfu-limits";
import { SFUError, type SFUFailureCode, type SFUSnapshot } from "./types";

export function connectionIsLive(connection: RTCPeerConnection): boolean {
  return connection.connectionState === "connected" && (connection.iceConnectionState === "connected" || connection.iceConnectionState === "completed");
}
export function connectionIsClosed(connection: RTCPeerConnection): boolean {
  return connection.connectionState === "closed";
}

/** Waits for the whole WebRTC transport. Each stage the path reaches for the first time (ICE checking, then a working ICE pair with
 * DTLS under way) starts a fresh stall window, so a slow link that keeps moving gets its time, up to CONNECTION_CEILING_MS, and one that
 * stops moving fails when its window ends. The ceiling counts from startedAt, so a caller that spent time on its offer exchange first keeps
 * one budget. A timeout stays `media_failed` so remote pulls keep their retry policy; the observed ICE state rides along for user-facing
 * classification. */
export async function waitForConnectionLive(connection: RTCPeerConnection, requireCurrent: () => void, stallMs: number, timeoutMessage = "Timed out waiting for the Chalk SFU peer connection", code: SFUFailureCode = "media_failed", startedAt = Date.now()): Promise<void> {
  const ceiling = startedAt + CONNECTION_CEILING_MS;
  let deadline = Math.min(Date.now() + stallMs, ceiling);
  let stage = ICE_STAGES.indexOf(connection.iceConnectionState);
  await waitFor(() => {
    requireCurrent();
    if (connectionIsLive(connection)) return true;
    const reached = ICE_STAGES.indexOf(connection.iceConnectionState);
    if (reached > stage) {
      stage = reached;
      deadline = Math.min(Date.now() + stallMs, ceiling);
    }
    if (Date.now() >= deadline) throw new SFUError(timeoutMessage, code, { iceConnectionState: connection.iceConnectionState });
    return false;
  }, CONNECTION_CEILING_MS);
}
// How far ICE has come: checking, then a working pair (DTLS runs on it next).
const ICE_STAGES: readonly RTCIceConnectionState[] = ["checking", "connected", "completed"];
/** RFC 6298's round-trip estimate (SRTT, RTTVAR) over the signaling calls the client has timed. stallMs is how long a connection
 * step may sit still: three retransmission timeouts (SRTT + 4 RTTVAR), between CONNECTION_TIMEOUT_MS and CONNECTION_CEILING_MS. */
export function roundTrip() {
  let srtt = 0;
  let rttvar = 0;
  return {
    observe(ms: number): void {
      rttvar = srtt ? 0.75 * rttvar + 0.25 * Math.abs(srtt - ms) : ms / 2;
      srtt = srtt ? 0.875 * srtt + 0.125 * ms : ms;
    },
    stallMs: (): number => Math.min(CONNECTION_CEILING_MS, Math.max(CONNECTION_TIMEOUT_MS, 3 * (srtt + 4 * rttvar))),
  };
}
// The MIDs of the sections an offer turns on: a section the SFU sends on, not one it keeps recvonly or inactive.
export function activeOfferedMids(offerSDP: string): ReadonlySet<string> {
  const mids = new Set<string>();
  for (const section of offerSDP.split(/\r?\n(?=m=)/)) {
    const mid = /\r?\na=mid:(\S+)/.exec(section)?.[1];
    if (mid !== undefined && !/\r?\na=(?:recvonly|inactive)\b/.test(section)) mids.add(mid);
  }
  return mids;
}
// The MID of the m-section that owns the BUNDLE transport: the first one in the group of the last local description.
export function bundleTagOf(connection: RTCPeerConnection): string | undefined {
  return /(?:^|\r?\n)a=group:BUNDLE[ \t]+(\S+)/.exec(connection.localDescription?.sdp ?? "")?.[1];
}
export function requireTransceiverMid(transceiver: RTCRtpTransceiver): string {
  if (transceiver.mid === null) throw new SFUError("Browser did not assign a media section", "media_failed");
  return transceiver.mid;
}
export function safeStopTrack(track: MediaStreamTrack, onError: (error: unknown) => void): void {
  try {
    track.stop();
  } catch (error) {
    onError(error);
  }
}
export function safeStopTransceiver(transceiver: RTCRtpTransceiver, onError: (error: unknown) => void): void {
  // On React Native a stopped transceiver is gone natively, so a second stop() rejects with "Could not get transceiver" and nothing can catch it.
  if (transceiver.direction === "stopped" || transceiver.currentDirection === "stopped") return;
  try {
    transceiver.stop();
  } catch (error) {
    onError(error);
  }
}
export async function createLocalOffer(connection: RTCPeerConnection, options?: RTCOfferOptions) {
  const offer = await connection.createOffer(options);
  await connection.setLocalDescription(offer);
  return requireDescription(offer);
}
export function observeConnectionState(
  peerState: RTCPeerConnectionState,
  iceState: RTCIceConnectionState,
  started: boolean,
):
  | (Pick<SFUSnapshot, "failure"> & {
      readonly phase: SFUSnapshot["connection"]["phase"];
    })
  | null {
  // The page closes a connection only after it stopped watching it, so a close seen here is the browser's own, as when the computer slept.
  if (peerState === "failed" || peerState === "closed") return { phase: "failed", failure: { code: "peer_connection_failed", recoverable: true } };
  if (iceState === "failed") return { phase: "failed", failure: { code: "ice_connection_failed", recoverable: true } };
  if (peerState === "disconnected" || iceState === "disconnected") return { phase: "recovering", failure: null };
  if (started && peerState === "connected" && (iceState === "connected" || iceState === "completed")) return { phase: "live", failure: null };
  return null;
}
/** Video on screen outside the tab: a video element in picture-in-picture, and every video in a Document Picture-in-Picture window. */
export function pictureInPictureTracks(): readonly MediaStreamTrack[] {
  if (typeof document === "undefined" || typeof HTMLVideoElement === "undefined" || typeof MediaStream === "undefined") return [];
  const video = document.pictureInPictureElement;
  const element = video instanceof HTMLVideoElement && video.srcObject instanceof MediaStream ? video.srcObject.getVideoTracks() : [];
  return [...element, ...documentPictureInPictureTracks()];
}
export function pageIsHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}
// Picture-in-picture events bubble from the video element to the document.
export const PAGE_VISIBILITY_EVENTS = ["visibilitychange", "enterpictureinpicture", "leavepictureinpicture"] as const;
export function firefoxCameraSimulcastUnsupported(): boolean {
  // Firefox accepts RID encodings but can pause 720p h on an unthrottled link.
  // Capabilities do not expose that allocation policy. Preserve the single-
  // camera path for Gecko Firefox; FxiOS uses WebKit and is not matched.
  return typeof navigator !== "undefined" && /\bFirefox\/\d+/i.test(navigator.userAgent);
}

/** Settles like `operation`, or rejects with `expired()` once `ms` pass. `expired` runs when the timer fires, so it can record the expiry. */
export function withDeadline<T>(operation: Promise<T>, ms: number, expired: () => Error): Promise<T> {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = globalThis.setTimeout(() => reject(expired()), ms);
  });
  return Promise.race([operation, deadline]).finally(() => globalThis.clearTimeout(timer));
}

/** The transceiver whose receiver carries `track`. */
export function transceiverOf(connection: RTCPeerConnection, track: MediaStreamTrack): RTCRtpTransceiver | undefined {
  return connection.getTransceivers().find((item) => item.receiver.track === track);
}
