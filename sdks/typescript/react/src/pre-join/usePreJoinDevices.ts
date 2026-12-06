import type { JoinOptions } from "@q9labsai/chalk-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NO_DETECTED_DEVICES, watchMediaDevices, type DetectedMediaDevices } from "../internal/media-devices";
import { playSpeakerTestTone } from "../internal/speaker-test";
import { useInputLevel } from "../internal/useInputLevel";
import { useMirrorSetting } from "../internal/useMirrorSetting";
import { readRememberedDevices, rememberDevices, type RememberedDevices } from "./remembered-devices";
import { usePreviewCapture } from "./preview-capture";
import { useInputPermissions, type InputPermissions, type PreJoinAccess } from "./input-permissions";

/**
 * `checking` reads the browser's permission, `ask` waits for the visitor to turn devices on, `requesting` waits for the browser prompt,
 * `blocked` means the browser refuses, and `granted` means the preview can run.
 */
export type { PreJoinAccess } from "./input-permissions";

/** The device choice to hand to `client.join()`. Devices that are not live join off. */
export type PreJoinJoinOptions = Required<Pick<JoinOptions, "microphone" | "camera">> & Pick<JoinOptions, "microphoneDeviceId" | "cameraDeviceId" | "speakerDeviceId">;

export type PreJoinDevices = {
  readonly access: PreJoinAccess;
  /** Asks the browser for camera and microphone together and turns both on. Also the retry after `blocked`. */
  readonly requestAccess: () => void;
  readonly microphones: readonly MediaDeviceInfo[];
  readonly cameras: readonly MediaDeviceInfo[];
  readonly speakers: readonly MediaDeviceInfo[];
  readonly microphoneId: string | undefined;
  readonly cameraId: string | undefined;
  readonly speakerId: string | undefined;
  /** Live and wanted: what the visitor would join with. */
  readonly microphoneOn: boolean;
  readonly cameraOn: boolean;
  /** Access is granted but the browser has no device, or could not open it. */
  readonly microphoneMissing: boolean;
  readonly cameraMissing: boolean;
  readonly setMicrophoneOn: (on: boolean) => void;
  readonly setCameraOn: (on: boolean) => void;
  readonly selectMicrophone: (deviceId: string) => void;
  readonly selectCamera: (deviceId: string) => void;
  readonly selectSpeaker: (deviceId: string) => void;
  readonly cameraTrack: MediaStreamTrack | null;
  /** The microphone's loudness from 0 to 100. */
  readonly microphoneLevel: number;
  readonly mirrored: boolean;
  /** Safari and iOS cannot pick an output, so the speaker row stays hidden there. */
  readonly canChooseSpeaker: boolean;
  readonly speakerTesting: boolean;
  /** Plays the test tone through the chosen speaker. Never rejects: a tone the browser refuses leaves nothing for the visitor to fix. */
  readonly testSpeaker: () => Promise<void>;
  readonly joinOptions: PreJoinJoinOptions;
  /** Remembers the choice, so the next visit can skip this step, and returns what to join with. */
  readonly commit: () => PreJoinJoinOptions;
};

/**
 * Owns the one preview stream shown before joining: it opens the camera and microphone the visitor wants, follows device changes,
 * remembers the choice per browser, and stops every track when the component unmounts, so the camera light goes off.
 */
export function usePreJoinDevices(options: { readonly initialDevices?: Pick<RememberedDevices, "microphone" | "camera"> } = {}): PreJoinDevices {
  const [choice, setChoice] = useState<RememberedDevices>(() => ({ ...(readRememberedDevices() ?? { microphone: true, camera: true }), ...options.initialDevices }));
  const [devices, setDevices] = useState<DetectedMediaDevices | null>(null);
  const [captureAttempts, setCaptureAttempts] = useState(0);
  const [speakerTesting, setSpeakerTesting] = useState(false);
  const [mirrored] = useMirrorSetting();
  const refreshDevices = useRef<() => void>(() => undefined);
  const { access, setAccess, inputPermissions } = useInputPermissions();

  const latestChoice = useRef(choice);
  const inputChoiceTouched = useRef(false);
  const speakerChoiceTouched = useRef(false);
  const update = (change: Partial<RememberedDevices>) => {
    const next = { ...latestChoice.current, ...change };
    latestChoice.current = next;
    setChoice(next);
  };
  const updateInput = (change: Partial<RememberedDevices>) => {
    inputChoiceTouched.current = true;
    update(change);
  };

  const microphones = devices?.audioinput ?? NO_DETECTED_DEVICES.audioinput;
  const cameras = devices?.videoinput ?? NO_DETECTED_DEVICES.videoinput;
  const speakers = devices?.audiooutput ?? NO_DETECTED_DEVICES.audiooutput;
  const chosenMicrophone = knownDevice(choice.microphoneDeviceId, microphones);
  const chosenCamera = knownDevice(choice.cameraDeviceId, cameras);
  const chosenSpeaker = knownDevice(choice.speakerDeviceId, speakers);
  const devicesKnown = devices !== null;

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [subscription] Enumerate devices and follow devicechange; remove the listener and ignore late results on cleanup.
  useEffect(() => {
    if (!navigator.mediaDevices) {
      setDevices(NO_DETECTED_DEVICES);
      return;
    }
    const watch = watchMediaDevices(setDevices);
    refreshDevices.current = watch.refresh;
    return watch.stop;
  }, []);

  const wants = captureWants(access, choice, inputPermissions);
  const wantMicrophone = wants.microphone;
  const wantCamera = wants.camera;
  const hasMicrophone = microphones.length > 0;
  const hasCamera = cameras.length > 0;
  const capture = usePreviewCapture(devicesKnown, wantMicrophone, wantCamera, chosenMicrophone, chosenCamera, hasMicrophone, hasCamera, captureAttempts, access === "requesting", microphones, cameras, refreshDevices, setAccess);

  const granted = access === "granted";
  const microphonePermitted = inputPermitted("microphone", access, inputPermissions);
  const cameraPermitted = inputPermitted("camera", access, inputPermissions);
  const microphoneMissing = microphonePermitted && (capture.missing.has("microphone") || (devicesKnown && !hasMicrophone));
  const cameraMissing = cameraPermitted && (capture.missing.has("camera") || (devicesKnown && !hasCamera));
  const microphoneOn = microphonePermitted && choice.microphone && !microphoneMissing;
  const cameraOn = cameraPermitted && choice.camera && !cameraMissing;
  const microphoneId = chosenMicrophone ?? knownDevice(capture.microphone?.getSettings().deviceId, microphones) ?? microphones[0]?.deviceId;
  const cameraId = chosenCamera ?? knownDevice(capture.camera?.getSettings().deviceId, cameras) ?? cameras[0]?.deviceId;
  const canChooseSpeaker = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
  const speakerId = chosenSpeaker ?? speakers[0]?.deviceId;
  const microphoneLevel = useInputLevel(microphoneOn ? capture.microphone : null);

  const testSpeaker = useCallback(async () => {
    setSpeakerTesting(true);
    try {
      await playSpeakerTestTone(chosenSpeaker);
    } catch {
      /* A refused tone, for example by autoplay rules, leaves the speaker row as it was. */
    } finally {
      setSpeakerTesting(false);
    }
  }, [chosenSpeaker]);

  const joinOptions = useMemo<PreJoinJoinOptions>(
    () => ({
      microphone: microphoneOn,
      camera: cameraOn,
      ...(microphonePermitted && microphoneId ? { microphoneDeviceId: microphoneId } : {}),
      ...(cameraPermitted && cameraId ? { cameraDeviceId: cameraId } : {}),
      ...(granted && canChooseSpeaker && chosenSpeaker ? { speakerDeviceId: chosenSpeaker } : {}),
    }),
    [granted, microphonePermitted, cameraPermitted, microphoneOn, cameraOn, microphoneId, cameraId, canChooseSpeaker, chosenSpeaker],
  );

  return {
    access,
    requestAccess: () => {
      setAccess("requesting");
      setCaptureAttempts((count) => count + 1);
      updateInput({ microphone: true, camera: true });
    },
    microphones,
    cameras,
    speakers,
    microphoneId,
    cameraId,
    speakerId,
    microphoneOn,
    cameraOn,
    microphoneMissing,
    cameraMissing,
    setMicrophoneOn: (on) => updateInput({ microphone: on }),
    setCameraOn: (on) => updateInput({ camera: on }),
    selectMicrophone: (deviceId) => updateInput({ microphoneDeviceId: deviceId }),
    selectCamera: (deviceId) => updateInput({ cameraDeviceId: deviceId }),
    selectSpeaker: (deviceId) => {
      speakerChoiceTouched.current = true;
      update({ speakerDeviceId: deviceId });
    },
    cameraTrack: cameraOn ? capture.camera : null,
    microphoneLevel,
    mirrored,
    canChooseSpeaker,
    speakerTesting,
    testSpeaker,
    joinOptions,
    commit: () => {
      rememberCommitChoice(latestChoice.current, granted, Boolean(options.initialDevices), inputChoiceTouched.current, speakerChoiceTouched.current);
      return joinOptions;
    },
  };
}

function captureWants(access: PreJoinAccess, choice: RememberedDevices, permissions: InputPermissions): { readonly microphone: boolean; readonly camera: boolean } {
  return {
    microphone: choice.microphone && (access === "requesting" || inputPermitted("microphone", access, permissions)),
    camera: choice.camera && (access === "requesting" || inputPermitted("camera", access, permissions)),
  };
}

// A prompt or denial for one input must not stop an input the browser already granted from opening.
function inputPermitted(input: "microphone" | "camera", access: PreJoinAccess, permissions: InputPermissions): boolean {
  return permissions[input] === "granted" || (permissions[input] === undefined && access === "granted");
}

function rememberCommitChoice(choice: RememberedDevices, granted: boolean, seeded: boolean, inputTouched: boolean, speakerTouched: boolean): void {
  if (!granted) return;
  if (!seeded || inputTouched) return rememberDevices(choice);
  if (!speakerTouched) return;
  const saved = readRememberedDevices() ?? { microphone: true, camera: true };
  rememberDevices({ ...saved, ...(choice.speakerDeviceId ? { speakerDeviceId: choice.speakerDeviceId } : {}) });
}

/** A remembered device only counts while the browser still lists it. */
function knownDevice(deviceId: string | undefined, listed: readonly MediaDeviceInfo[]): string | undefined {
  return deviceId !== undefined && listed.some((device) => device.deviceId === deviceId) ? deviceId : undefined;
}
