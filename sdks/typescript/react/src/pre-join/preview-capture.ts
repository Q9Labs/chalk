import { useEffect, useRef, useState } from "react";
import type { PreJoinAccess } from "./input-permissions";

export type CaptureSource = "microphone" | "camera";
export type CaptureFailure = "denied" | "missing" | "failed";
export type Capture = {
  readonly microphone: MediaStreamTrack | null;
  readonly camera: MediaStreamTrack | null;
  readonly missing: ReadonlySet<CaptureSource>;
  readonly denied: boolean;
};
export const NOTHING_CAPTURED: Capture = { microphone: null, camera: null, missing: new Set(), denied: false };

export function usePreviewCapture(
  devicesKnown: boolean,
  wantMicrophone: boolean,
  wantCamera: boolean,
  chosenMicrophone: string | undefined,
  chosenCamera: string | undefined,
  hasMicrophone: boolean,
  hasCamera: boolean,
  captureAttempts: number,
  requesting: boolean,
  microphones: readonly MediaDeviceInfo[],
  cameras: readonly MediaDeviceInfo[],
  refreshDevices: { readonly current: () => void },
  setAccess: (access: PreJoinAccess) => void,
): Capture {
  const [capture, setCapture] = useState<Capture>(NOTHING_CAPTURED);
  const [generation, setGeneration] = useState(0);
  const stream = useRef<MediaStream | null>(null);
  // A device that failed to open gets another try when the browser lists a different set of devices.
  const retryMicrophone = capture.missing.has("microphone") ? microphones.map((device) => device.deviceId).join() : "";
  const retryCamera = capture.missing.has("camera") ? cameras.map((device) => device.deviceId).join() : "";

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [resource] Open one preview stream for the wanted devices; replace it only when the new one is ready and stop late captures on cleanup.
  useEffect(() => {
    if (!devicesKnown) return;
    if (!wantMicrophone && !wantCamera) {
      adopt(stream, null);
      setCapture(NOTHING_CAPTURED);
      return;
    }
    // A device the visitor turned off stops now; the others keep running until their replacement is ready.
    if (!wantMicrophone) stream.current?.getAudioTracks().forEach((track) => track.stop());
    if (!wantCamera) stream.current?.getVideoTracks().forEach((track) => track.stop());
    let cancelled = false;
    let settled = false;
    const held: MediaStream[] = [];
    void openPreview(wantMicrophone ? { deviceId: chosenMicrophone } : false, wantCamera ? { deviceId: chosenCamera } : false, held).then((opened) => {
      if (cancelled) {
        opened.stream?.getTracks().forEach((track) => track.stop());
        return;
      }
      settled = true;
      adopt(stream, opened.stream);
      const tracks = { microphone: opened.stream?.getAudioTracks()[0] ?? null, camera: opened.stream?.getVideoTracks()[0] ?? null };
      for (const track of [tracks.microphone, tracks.camera]) track?.addEventListener("ended", () => setGeneration((count) => count + 1), { once: true });
      setCapture({ ...tracks, missing: opened.missing, denied: opened.denied });
      if (opened.denied) setAccess("blocked");
      else if (requesting) setAccess("granted");
      refreshDevices.current();
    });
    return () => {
      cancelled = true;
      // A fallback capture that is still waiting on the next one must not outlive the step.
      if (!settled) held.forEach((captured) => captured.getTracks().forEach((track) => track.stop()));
    };
  }, [devicesKnown, wantMicrophone, wantCamera, chosenMicrophone, chosenCamera, hasMicrophone, hasCamera, retryMicrophone, retryCamera, generation, captureAttempts, requesting, refreshDevices, setAccess]);

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [resource] Stop the preview tracks when the step unmounts so the camera light goes off.
  useEffect(() => () => adopt(stream, null), []);

  return capture;
}

/** Keeps the previous stream running until its replacement is ready, so a camera switch never flashes black. */
function adopt(current: { current: MediaStream | null }, next: MediaStream | null): void {
  current.current?.getTracks().forEach((track) => track.stop());
  current.current = next;
}

type Request = false | { readonly deviceId: string | undefined };

/** `held` collects every stream as soon as the browser hands it over, so the caller can stop it before the whole sequence ends. */
export async function openPreview(microphone: Request, camera: Request, held: MediaStream[]): Promise<{ readonly stream: MediaStream | null; readonly missing: ReadonlySet<CaptureSource>; readonly denied: boolean }> {
  const together = await attempt(microphone, camera, held);
  if (together.stream) return { stream: together.stream, missing: new Set(), denied: false };
  // One absent, busy or refused device fails a combined request, so each wanted device gets its own try.
  const separate = microphone && camera ? [await attempt(microphone, false, held), await attempt(false, camera, held)] : [together];
  const sources: readonly CaptureSource[] = microphone && camera ? ["microphone", "camera"] : [microphone ? "microphone" : "camera"];
  const tracks = separate.flatMap((result) => result.stream?.getTracks() ?? []);
  const missing = new Set(sources.filter((_, index) => separate[index]?.stream === undefined));
  return { stream: tracks.length > 0 ? new MediaStream(tracks) : null, missing, denied: tracks.length === 0 && separate.some((result) => result.failure === "denied") };
}

async function attempt(microphone: Request, camera: Request, held: MediaStream[]): Promise<{ readonly stream?: MediaStream; readonly failure?: CaptureFailure }> {
  if (!microphone && !camera) return { failure: "missing" };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: constraint(microphone), video: constraint(camera) });
    held.push(stream);
    return { stream };
  } catch (cause) {
    return { failure: classify(cause) };
  }
}

function constraint(request: Request): boolean | MediaTrackConstraints {
  if (!request) return false;
  return request.deviceId === undefined ? true : { deviceId: { exact: request.deviceId } };
}

function classify(cause: unknown): CaptureFailure {
  const name = cause instanceof DOMException ? cause.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "missing";
  return "failed";
}
