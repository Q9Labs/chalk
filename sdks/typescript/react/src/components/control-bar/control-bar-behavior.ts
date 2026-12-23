import { mergeDevices, withSelectedDeviceFallback, type MediaDevice } from "./control-bar-devices";
import { DEFAULT_CONTROL_BAR_BUTTONS, type ConnectedControlBarProps, type ControlBarButtonName, type ControlBarSurfaceProps } from "./control-bar-props";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type React from "react";

import { commandFailure, recordingFailure, type MediaCommandSource, type MediaCommandAction } from "./command-failure";
import { mediaToggleTarget } from "./media-toggle";
import { useMirrorSetting } from "../../internal/useMirrorSetting";
import { getNoiseSuppression, setNoiseSuppression, subscribeNoiseSuppression, type ClientFailure, type SpaceSnapshot } from "@q9labsai/chalk-client";
import { useCan, useCanDrawWhiteboard, useConnection, useChat, useMedia, useParticipants, useRecording, useSelf, useSpaceClient } from "../../bindings/hooks";
import { NO_DETECTED_DEVICES, watchMediaDevices } from "../../internal/media-devices";
import { playSpeakerTestTone } from "../../internal/speaker-test";
import { getParticipantThemeVariables, type ParticipantGradientPreference } from "../../utils/colorGenerator";
import { useDeviceAccess } from "../device-access/useDeviceAccess";
import { useJoinRefusals } from "../device-access/useJoinRefusals";
import type { DeviceKind } from "../device-access/model";
import { deviceAccessControls } from "./device-access-controls";

export type { MediaDevice } from "./control-bar-devices";
export type { ControlBarButtonName, ControlBarSurfaceProps } from "./control-bar-props";
export { DEFAULT_CONTROL_BAR_BUTTONS } from "./control-bar-props";

interface ControlBarSurfaceBehaviorOptions {
  readonly density: "comfortable" | "compact";
  readonly buttons?: ControlBarButtonName[];
  readonly audioInputDevices?: readonly MediaDevice[];
  readonly audioOutputDevices?: readonly MediaDevice[];
  readonly videoInputDevices?: readonly MediaDevice[];
  readonly selectedAudioInput?: string;
  readonly selectedAudioOutput?: string;
  readonly selectedVideoInput?: string;
  readonly participantColorSeed?: string;
  readonly participantGradientPreference?: ParticipantGradientPreference;
  readonly detectDevices?: boolean;
}

interface ControlBarSurfaceBehavior {
  readonly themeVariables: React.CSSProperties;
  readonly buttonsToRender: readonly ControlBarButtonName[];
  readonly effectiveAudioInputDevices: readonly MediaDevice[];
  readonly effectiveAudioOutputDevices: readonly MediaDevice[];
  readonly effectiveVideoInputDevices: readonly MediaDevice[];
  readonly showLeave: boolean;
}

export function useControlBarSurfaceBehavior({
  density,
  buttons,
  audioInputDevices,
  audioOutputDevices,
  videoInputDevices,
  selectedAudioInput,
  selectedAudioOutput,
  selectedVideoInput,
  participantColorSeed,
  participantGradientPreference,
  detectDevices = true,
}: ControlBarSurfaceBehaviorOptions): ControlBarSurfaceBehavior {
  const themeVariables = useMemo(() => getParticipantThemeVariables(participantColorSeed, participantGradientPreference), [participantColorSeed, participantGradientPreference]);
  const [detectedDevices, setDetectedDevices] = useState(NO_DETECTED_DEVICES);
  const buttonsToRender = buttons ?? DEFAULT_CONTROL_BAR_BUTTONS;

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [subscription] Enumerate media devices and observe devicechange; remove the listener and ignore late enumeration on cleanup.
  useEffect(() => {
    if (!detectDevices || density !== "comfortable") return;
    return watchMediaDevices(setDetectedDevices).stop;
  }, [density, detectDevices]);

  const effectiveAudioInputDevices = withSelectedDeviceFallback(mergeDevices(audioInputDevices, detectedDevices.audioinput), selectedAudioInput, "Current microphone", "audioinput");
  const effectiveAudioOutputDevices = withSelectedDeviceFallback(mergeDevices(audioOutputDevices, detectedDevices.audiooutput), selectedAudioOutput, "Current speaker", "audiooutput");
  const effectiveVideoInputDevices = withSelectedDeviceFallback(mergeDevices(videoInputDevices, detectedDevices.videoinput), selectedVideoInput, "Current camera", "videoinput");
  const showLeave = buttonsToRender.includes("leave");

  return {
    themeVariables,
    buttonsToRender,
    effectiveAudioInputDevices,
    effectiveAudioOutputDevices,
    effectiveVideoInputDevices,
    showLeave,
  };
}

interface ConnectedControlBarBehavior {
  readonly surfaceProps: ControlBarSurfaceProps;
  readonly commandError: ClientFailure | null;
  readonly mediaNotice?: string;
  /** The device being requested right now. The browser may be showing its own permission prompt for it. */
  readonly requestingDevice: "microphone" | "camera" | undefined;
  /** The access card could not load, so a refused device shows its failure the old way. */
  readonly cardUnavailable: boolean;
  readonly commandSource?: MediaCommandSource;
  readonly commandAction?: MediaCommandAction;
}

export function useConnectedControlBarBehavior(props: ConnectedControlBarProps): ConnectedControlBarBehavior {
  const [mirrored, setMirrored] = useMirrorSetting();
  const client = useSpaceClient();
  const self = useSelf();
  const participants = useParticipants();
  const media = useMedia();
  const chat = useChat();
  const recording = useRecording();
  const canPublishScreen = useCan("publishScreen");
  const canSendReaction = useCan("sendReaction");
  const canRaiseHand = useCan("raiseHand");
  const canDrawWhiteboard = useCanDrawWhiteboard();
  const canManageRecording = useCan("manageRecording");
  const connection = useConnection();
  const live = connection.status === "live";
  const microphoneEnabled = media.local.microphone.state === "enabled";
  const cameraEnabled = media.local.camera.state === "enabled";
  const microphoneTarget = mediaToggleTarget(media.local.microphone.state, live);
  const cameraTarget = mediaToggleTarget(media.local.camera.state, live);
  const screenSharing = media.local.screen.state === "enabled" || media.local.screen.state === "requesting";
  const recordingStatus = recording.current?.status;
  const isRecording = recordingStatus === "recording" || recordingStatus === "stopping";
  const isRecordingPending = recordingStatus === "starting" || recordingStatus === "stopping";
  const noiseSuppression = useSyncExternalStore(subscribeNoiseSuppression, () => getNoiseSuppression().enabled);
  const [commandError, setCommandError] = useState<ClientFailure | null>(null);
  const [commandSource, setCommandSource] = useState<MediaCommandSource>();
  const [commandAction, setCommandAction] = useState<MediaCommandAction>();
  const access = useDeviceAccess();

  const run = useCallback(
    async (command: () => Promise<unknown>, source?: MediaCommandSource, action?: MediaCommandAction) => {
      setCommandError(null);
      setCommandSource(undefined);
      setCommandAction(undefined);
      props.onCommandError?.(null, source === "speaker" ? undefined : source, source, action);
      try {
        await command();
        if (source && source !== "speaker") access.store.clear(source);
      } catch (cause) {
        const failure = commandFailure(cause);
        if (source && source !== "speaker") void access.store.report(source, failure, () => run(command, source, action));
        if (!props.onCommandError) {
          setCommandError(failure);
          setCommandSource(source);
          setCommandAction(action);
        }
        props.onCommandError?.(failure, source === "speaker" ? undefined : source, source, action, command);
      }
    },
    [props.onCommandError, access.store],
  );

  const turnOnAfterJoin = useCallback((device: "microphone" | "camera") => run(() => (device === "microphone" ? client.media.setMicrophoneEnabled(true) : client.media.setCameraEnabled(true)), device, "start"), [run, client]);
  useJoinRefusals(access.store, connection.lastError, turnOnAfterJoin);

  const leave = useCallback(() => {
    if (props.onLeaveRequest) {
      props.onLeaveRequest();
      return;
    }
    void run(async () => {
      await client.leave({ initiator: "user" });
      props.onLeft?.();
    });
  }, [client, props.onLeaveRequest, props.onLeft, run]);

  const buttons = (props.buttons ?? DEFAULT_CONTROL_BAR_BUTTONS).filter((button) => {
    if (button === "screenshare") return canPublishScreen;
    if (button === "reactions") return canSendReaction;
    if (button === "handraise") return canRaiseHand;
    if (button === "whiteboard") return canDrawWhiteboard;
    if (button === "presenting") return canPublishScreen;
    if (button === "record") return canManageRecording;
    return true;
  });
  const audioInputDevices: MediaDevice[] = media.devices.microphones.map((device) => ({ ...device, kind: "audioinput" }));
  const audioOutputDevices: MediaDevice[] = media.devices.speakers.map((device) => ({ ...device, kind: "audiooutput" }));
  const videoInputDevices: MediaDevice[] = media.devices.cameras.map((device) => ({ ...device, kind: "videoinput" }));
  const toggleMicrophone = microphoneTarget === undefined ? undefined : () => void run(() => client.media.setMicrophoneEnabled(microphoneTarget), "microphone", microphoneTarget ? "start" : "stop");
  const toggleCamera = cameraTarget === undefined ? undefined : () => void run(() => client.media.setCameraEnabled(cameraTarget), "camera", cameraTarget ? "start" : "stop");
  const deviceAccess = deviceAccessControls({ access, media, client, run });
  const surfaceProps: ControlBarSurfaceProps = {
    ...props,
    detectDevices: false,
    buttons,
    deviceAccess,
    microphoneTrack: media.local.microphone.track,
    cameraTrack: media.local.camera.track,
    captureCameraPreview: client.media.captureCameraPreview,
    mirrored: props.mirrored ?? mirrored,
    onMirrorChange: props.onMirrorChange ?? (props.mirrored === undefined ? setMirrored : undefined),
    microphoneWarning: media.local.microphone.state === "failed" || media.local.microphone.state === "unavailable",
    cameraWarning: media.local.camera.state === "failed" || media.local.camera.state === "unavailable",
    noiseSuppression,
    onNoiseSuppressionChange: (enabled) => void run(() => setNoiseSuppression(enabled), "microphone"),
    onStartScreenShare: (options) =>
      void run(
        async () => {
          await client.media.setScreenShareEnabled(true, options);
        },
        "screen",
        "start",
      ),
    isMuted: !microphoneEnabled,
    microphonePending: media.local.microphone.state === "requesting",
    onCancelMicrophonePending: toggleMicrophone,
    mediaEnableDisabled: !live,
    reactionsDisabled: !live,
    cameraPending: media.local.camera.state === "requesting",
    onCancelCameraPending: toggleCamera,
    isVideoEnabled: cameraEnabled,
    isScreenSharing: screenSharing,
    isRecording,
    isRecordingPending,
    isRecordingIdle: recordingWaitsForMedia(recording.current, participants.roster),
    isChatOpen: props.activePanel === "chat",
    isParticipantsOpen: props.activePanel === "participants",
    isHandRaised: self.handRaised,
    unreadChatCount: chat.unreadCount,
    knockCount: self.can("manageAdmission") ? participants.admissionQueue.length : 0,
    audioInputDevices,
    audioOutputDevices,
    videoInputDevices,
    selectedAudioInput: media.selection.microphone ?? undefined,
    selectedAudioOutput: media.selection.speaker ?? undefined,
    selectedVideoInput: media.selection.camera ?? undefined,
    onTestSpeaker: () => void run(() => playSpeakerTestTone(media.selection.speaker ?? undefined), "speaker", "test"),
    onToggleMute: toggleMicrophone,
    onToggleVideo: toggleCamera,
    onAudioInputChange: (deviceId) => void run(() => client.media.selectMicrophone(deviceId), "microphone", "select"),
    onAudioOutputChange: (deviceId) => void run(() => client.media.selectSpeaker(deviceId), "speaker", "select"),
    onVideoInputChange: (deviceId) => void run(() => client.media.selectCamera(deviceId), "camera", "select"),
    onToggleScreenShare: () => void run(() => client.media.setScreenShareEnabled(!screenSharing), "screen", screenSharing ? "stop" : "start"),
    onToggleRecording: () => void run(() => toggleRecording(client.recording, recordingStatus === "recording")),
    onToggleChat: props.onToggleChat,
    onToggleParticipants: props.onToggleParticipants,
    onToggleHandRaise: () => void run(() => (self.handRaised ? client.participants.lowerHand() : client.participants.raiseHand())),
    onToggleWhiteboard: props.onToggleWhiteboard,
    isWhiteboardOpen: props.isWhiteboardOpen,
    onOpenReactions: props.onOpenReactions,
    onLeft: leave,
    onEndForEveryone: props.onEndForEveryone,
  };

  const requestingDevice = (["microphone", "camera"] as const).find((device) => media.local[device].state === "requesting");
  return { surfaceProps, commandError, commandSource, commandAction, requestingDevice, cardUnavailable: access.snapshot.unavailable, mediaNotice: failedMediaNoticeMessage(media.local, deviceAccess) };
}

/** A device with an access card already says what is wrong, so it gets no second notice. The notice names what failed in one line; turning the devices back on is its retry. */
export function failedMediaNotice(media: Pick<ReturnType<typeof useMedia>["local"], "microphone" | "camera">, cards: Partial<Record<DeviceKind, unknown>>): { readonly message: string; readonly devices: readonly ("microphone" | "camera")[] } | undefined {
  const devices = (["microphone", "camera"] as const).filter((device) => media[device].state === "failed" && !cards[device]);
  if (devices.length === 2) return { message: "Your microphone and camera didn’t reach the call.", devices };
  if (devices[0]) return { message: `Your ${devices[0]} didn’t reach the call.`, devices };
  return undefined;
}

function failedMediaNoticeMessage(media: Parameters<typeof failedMediaNotice>[0], cards: Parameters<typeof failedMediaNotice>[1]): string | undefined {
  return failedMediaNotice(media, cards)?.message;
}

/**
 * An automatic recording is "starting" from the moment the call opens, but runs only once somebody has something on. Sync
 * gives it a version 5 id (`automatic_recording.ex`); a recording a host starts has a version 4 id and never waits for media.
 */
function recordingWaitsForMedia(recording: SpaceSnapshot["recording"]["current"], roster: SpaceSnapshot["participants"]["roster"]): boolean {
  return recording?.status === "starting" && recording.recordingId[14] === "5" && !roster.some(({ media }) => [media.microphone, media.camera, media.screenShare].includes("active"));
}

/** A failed start or stop is named for the recording, so it never reads as a device problem. */
function toggleRecording(recording: ReturnType<typeof useSpaceClient>["recording"], isRecording: boolean): Promise<unknown> {
  const action = isRecording ? "stop" : "start";
  return (isRecording ? recording.stop() : recording.start()).catch((cause: unknown) => {
    throw recordingFailure(cause, action);
  });
}
