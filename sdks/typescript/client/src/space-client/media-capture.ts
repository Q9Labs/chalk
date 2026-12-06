import { describeMediaCaptureError } from "../media/capture-error";
import type { ConnectionMediaDevices } from "../connection/dependencies";
import { releaseTracks } from "../connection/media-devices";
import { ConnectionError } from "../connection/types";
import { V1SyncError } from "../sync/v1-error";
import type { MediaSlice } from "./types";

/** Sync answered the on with a refusal; a lost connection, a left call or a timeout is not one. */
export function refusedBySync(cause: unknown): boolean {
  return cause instanceof V1SyncError && cause.code === "terminal_failure";
}
export function selectInitialTracks(stream: MediaStream, intent: Readonly<Record<"microphone" | "camera", boolean>>, devices: Pick<ConnectionMediaDevices, "releaseTrack">): Map<"microphone" | "camera", MediaStreamTrack> {
  const tracks = stream.getTracks();
  const selected = new Map<"microphone" | "camera", MediaStreamTrack>();
  for (const [source, kind] of [
    ["microphone", "audio"],
    ["camera", "video"],
  ] as const) {
    if (!intent[source]) continue;
    const track = tracks.find((track) => track.kind === kind);
    if (track) selected.set(source, track);
  }
  const retained = new Set(selected.values());
  const unused = tracks.filter((track) => !retained.has(track));
  const complete = selected.size === Number(intent.microphone) + Number(intent.camera);
  releaseTracks(devices, complete ? unused : [...unused, ...retained]);
  if (!complete) throw new TypeError("Media capture did not return every requested track");
  return selected;
}
export function mediaDevicesOfKind(devices: readonly MediaDeviceInfo[], kind: MediaDeviceKind): MediaSlice["devices"]["microphones"] {
  return Object.freeze(devices.filter((device) => device.kind === kind).map((device) => Object.freeze({ deviceId: device.deviceId, label: device.label })));
}
export function captureError(cause: unknown, action: "join" | "setMicrophoneEnabled" | "setCameraEnabled" | "startScreenShare", permissionMessage: string): ConnectionError {
  if (cause instanceof ConnectionError) return cause;
  if (isPermissionDenied(cause)) return new ConnectionError({ code: "permission_denied", action, recoverable: true, message: permissionMessage }, { cause });
  const failure = describeMediaCaptureError(cause);
  return new ConnectionError({ ...failure, action, message: action === "startScreenShare" ? "Screen sharing could not start. Check screen recording permission and try again in a supported browser or app." : failure.message }, { cause });
}
export function isPermissionDenied(cause: unknown): boolean {
  return describeMediaCaptureError(cause).code === "permission_denied";
}
