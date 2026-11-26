import { useDeviceSheets } from "./useDeviceSheets";
import { commandFailureMessage } from "./command-failure";
import { LazyDeviceAccessWaiting } from "../device-access/LazyDeviceAccessCard";
import { isDeviceAccessFailure } from "../device-access/model";
import React, { Suspense, useEffect, useState } from "react";
import { ChalkIconButton, ChalkTooltip } from "../chalk-ui";
import { cn } from "../../utils/cn";
import { HandIcon, VolumeHighIcon } from "../../utils/icons";
import { DevicePopover, preloadDeviceSheet } from "../device-popover/DevicePopover";
import { ToastStack, type Toast } from "../toast-stack/ToastStack";
import { LeaveMenu } from "./LeaveMenu";
import { DockLayout } from "./DockLayout";
import { ShareControl } from "./ShareControl";
import { useConnectedControlBarBehavior, useControlBarSurfaceBehavior, type MediaDevice } from "./control-bar-behavior";
import type { ConnectedControlBarProps, ControlBarSurfaceProps as SurfaceBehaviorProps } from "./control-bar-props";
import { MediaGlyph, ShellIcon } from "./ShellIcon";
import { nextCamera } from "./next-camera";
import { ShellStyles } from "./ShellStyles";
export type { ControlBarButtonName } from "./control-bar-props";

interface HelperInstallProps {
  readonly helperInstallUrl?: string;
}

type ControlBarSurfaceProps = SurfaceBehaviorProps & HelperInstallProps;
export type ControlBarProps = ConnectedControlBarProps & HelperInstallProps;

export function ControlBarPresentation(props: ControlBarSurfaceProps): React.JSX.Element {
  return <ControlBarSurface {...props} detectDevices={props.displayOnly ? false : props.detectDevices} />;
}

/** The selected device's name, or the first one when none is chosen yet, for a row of the More sheet. */
function DeviceValue({ devices, selectedDeviceId }: { readonly devices: readonly MediaDevice[]; readonly selectedDeviceId?: string }) {
  const device = devices.find((candidate) => candidate.deviceId === selectedDeviceId) ?? devices[0];
  return device?.label ? <span className="chalk-sheet-value">{device.label}</span> : null;
}

export const ControlBarSurface = React.memo((props: ControlBarSurfaceProps) => {
  const { buttonsToRender, effectiveAudioInputDevices, effectiveAudioOutputDevices, effectiveVideoInputDevices, showLeave } = useControlBarSurfaceBehavior({ ...props, density: props.density ?? "comfortable", detectDevices: props.detectDevices ?? true });
  const [canCaptureDisplay, setCanCaptureDisplay] = useState(false);
  const { microphoneOpen, setMicrophoneOpen, cameraOpen, setCameraOpen } = useDeviceSheets(props.microphonePicker);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] Detect display-capture support after hydration so server and first client markup agree.
  useEffect(() => setCanCaptureDisplay(typeof navigator.mediaDevices?.getDisplayMedia === "function"), []);
  const has = (button: (typeof buttonsToRender)[number]) => buttonsToRender.includes(button);
  const iconButton = (label: string, icon: React.ReactNode, onClick?: () => void, active?: boolean, badge = 0) => (
    <ChalkTooltip
      trigger={
        <ChalkIconButton size="lg" aria-label={label} aria-pressed={active} onClick={onClick}>
          {icon}
          {badge > 0 ? <span className="chalk-shell-dot" aria-label={`${badge} unread`} /> : null}
        </ChalkIconButton>
      }
    >
      {label}
    </ChalkTooltip>
  );
  const chat = has("chat") && (props.onToggleChat || props.displayOnly) ? iconButton("Chat", <ShellIcon name="chat" />, props.onToggleChat, props.isChatOpen, props.isChatOpen ? 0 : props.unreadChatCount) : null;
  const reactions =
    has("reactions") && (props.onOpenReactions || props.displayOnly) ? (
      <ChalkTooltip
        trigger={
          <ChalkIconButton
            size="lg"
            className="chalk-shell-reactions-button"
            data-reactions-trigger
            data-hand-raised={props.isHandRaised || undefined}
            aria-label={props.isHandRaised ? "Reactions, hand raised" : "Reactions"}
            aria-expanded={props.reactionsOpen}
            onClick={props.onOpenReactions}
            disabled={props.reactionsDisabled}
          >
            <ShellIcon name="smile" className="chalk-shell-reactions-smile" />
            <ShellIcon name="hand" className="chalk-shell-reactions-hand" />
          </ChalkIconButton>
        }
      >
        Reactions
      </ChalkTooltip>
    ) : null;
  return (
    <div data-part="dock" className={cn("chalk-shell-dock", props.className)} role="toolbar" aria-label="Space controls" onPointerDown={(event) => event.currentTarget.setAttribute("data-input", "pointer")} onKeyDown={(event) => event.currentTarget.setAttribute("data-input", "keyboard")}>
      <ShellStyles />
      {has("mic") ? (
        <DevicePopover
          type="mic"
          isActive={!props.isMuted}
          busy={props.microphonePending}
          onCancelPending={props.onCancelMicrophonePending}
          toggleDisabled={props.mediaEnableDisabled && props.isMuted}
          onToggle={props.onToggleMute ?? (() => {})}
          devices={effectiveAudioInputDevices}
          selectedDeviceId={props.selectedAudioInput}
          onDeviceChange={props.onAudioInputChange ?? (() => {})}
          secondaryDevices={effectiveAudioOutputDevices}
          selectedSecondaryDeviceId={props.selectedAudioOutput}
          onSecondaryDeviceChange={props.onAudioOutputChange}
          track={props.microphoneTrack}
          warning={props.microphoneWarning}
          speakingWhileMuted={props.speakingWhileMuted}
          noiseSuppression={props.noiseSuppression}
          onNoiseSuppressionChange={props.onNoiseSuppressionChange}
          onTestSpeaker={props.onTestSpeaker}
          access={props.deviceAccess?.microphone}
          sheetOpen={microphoneOpen}
          onSheetOpenChange={setMicrophoneOpen}
        />
      ) : null}
      {has("video") ? (
        <DevicePopover
          type="video"
          isActive={props.isVideoEnabled ?? true}
          busy={props.cameraPending}
          onCancelPending={props.onCancelCameraPending}
          toggleDisabled={props.mediaEnableDisabled && !props.isVideoEnabled}
          onToggle={props.onToggleVideo ?? (() => {})}
          devices={effectiveVideoInputDevices}
          selectedDeviceId={props.selectedVideoInput}
          onDeviceChange={props.onVideoInputChange ?? (() => {})}
          track={props.cameraTrack}
          captureCameraPreview={props.captureCameraPreview}
          warning={props.cameraWarning}
          mirrored={props.mirrored}
          onMirrorChange={props.onMirrorChange}
          access={props.deviceAccess?.camera}
          sheetOpen={cameraOpen}
          onSheetOpenChange={setCameraOpen}
        />
      ) : null}
      {has("screenshare") && canCaptureDisplay ? (
        <ShareControl
          helperInstallUrl={props.helperInstallUrl}
          access={props.deviceAccess?.screen}
          disabled={props.mediaEnableDisabled && !props.isScreenSharing}
          startDisabled={props.mediaEnableDisabled}
          sharing={props.isScreenSharing ?? false}
          onToggle={props.onToggleScreenShare}
          onStart={props.onStartScreenShare}
        />
      ) : null}
      {has("presenting") && (props.onPresent || props.displayOnly) ? <span className="chalk-shell-desktop">{iconButton(props.isPresenting ? "Presenting" : "Present", <ShellIcon name="present" />, props.onPresent, props.isPresenting)}</span> : null}
      {reactions}
      {(!reactions || props.reactionsDisabled) && has("handraise") ? iconButton(props.isHandRaised ? "Lower hand" : "Raise hand", <HandIcon />, props.onToggleHandRaise, props.isHandRaised) : null}
      {has("whiteboard") && (props.onToggleWhiteboard || props.displayOnly) ? <span className="chalk-shell-desktop">{iconButton("Board", <ShellIcon name="pen" />, props.onToggleWhiteboard, props.isWhiteboardOpen)}</span> : null}
      {has("record") && (props.onToggleRecording || props.displayOnly) ? (
        <span className="chalk-shell-record chalk-shell-desktop" data-pending={props.isRecordingPending || undefined}>
          {iconButton(props.isRecording ? "Stop recording" : "Record", <ShellIcon name="rec" />, props.isRecordingPending ? undefined : props.onToggleRecording, props.isRecording)}
        </span>
      ) : null}

      <span className="chalk-shell-phone">
        <DockLayout
          layout={props.layout ?? "focus"}
          onLayoutChange={props.onLayoutChange ?? (() => {})}
          onOpen={preloadDeviceSheet}
          devices={
            <DockDeviceRows
              showMicrophone={has("mic")}
              showCamera={has("video")}
              onOpenMicrophone={() => setMicrophoneOpen(true)}
              onOpenCamera={() => setCameraOpen(true)}
              audioInputDevices={effectiveAudioInputDevices}
              selectedAudioInput={props.selectedAudioInput}
              videoInputDevices={effectiveVideoInputDevices}
              selectedVideoInput={props.selectedVideoInput}
            />
          }
        >
          {has("video") && effectiveVideoInputDevices.length >= 2 ? (
            <button
              type="button"
              className="chalk-sheet-row"
              disabled={!props.onVideoInputChange}
              onClick={() => {
                const camera = nextCamera(effectiveVideoInputDevices, props.selectedVideoInput, props.cameraTrack);
                if (camera) props.onVideoInputChange?.(camera.deviceId);
              }}
            >
              <ShellIcon name="flip" />
              <span>Flip camera</span>
            </button>
          ) : null}
          {has("screenshare") && canCaptureDisplay ? (
            <button type="button" className="chalk-sheet-row" disabled={props.mediaEnableDisabled && !props.isScreenSharing} onClick={props.deviceAccess?.screen ? () => props.deviceAccess?.screen?.onOpenChange(true) : props.onToggleScreenShare}>
              <ShellIcon name="share" />
              <span>{props.isScreenSharing ? "Stop sharing" : "Share screen"}</span>
            </button>
          ) : null}
          {has("presenting") && props.onPresent ? (
            <button type="button" className="chalk-sheet-row" onClick={props.onPresent}>
              <ShellIcon name="present" />
              <span>{props.isPresenting ? "Presenting" : "Present"}</span>
            </button>
          ) : null}
          {has("whiteboard") ? (
            <button type="button" className="chalk-sheet-row" onClick={props.onToggleWhiteboard}>
              <ShellIcon name="pen" />
              <span>Board</span>
            </button>
          ) : null}
          {has("chat") ? (
            <button type="button" className="chalk-sheet-row" onClick={props.onToggleChat}>
              <ShellIcon name="chat" />
              <span>Chat</span>
              {props.unreadChatCount && !props.isChatOpen ? (
                <span className="chalk-sheet-badge" aria-label={`${props.unreadChatCount} unread`}>
                  {props.unreadChatCount}
                </span>
              ) : null}
              <ShellIcon name="right" size={20} className="chalk-shell-sheet-end" />
            </button>
          ) : null}
          {has("participants") ? (
            <button type="button" className="chalk-sheet-row" onClick={props.onToggleParticipants}>
              <ShellIcon name="users" />
              <span>People</span>
              <ShellIcon name="right" size={20} className="chalk-shell-sheet-end" />
            </button>
          ) : null}
        </DockLayout>
      </span>
      <DockLeave show={showLeave} onLeft={props.onLeft} onEndForEveryone={props.onEndForEveryone} />
      <span className="chalk-shell-corner chalk-shell-chat">{chat}</span>
    </div>
  );
});
ControlBarSurface.displayName = "ControlBarSurface";
/** The device rows of the phone dock's sheet; each opens its device sheet. */
function DockDeviceRows({
  showMicrophone,
  showCamera,
  onOpenMicrophone,
  onOpenCamera,
  audioInputDevices,
  selectedAudioInput,
  videoInputDevices,
  selectedVideoInput,
}: {
  readonly showMicrophone: boolean;
  readonly showCamera: boolean;
  readonly onOpenMicrophone: () => void;
  readonly onOpenCamera: () => void;
  readonly audioInputDevices: readonly MediaDevice[];
  readonly selectedAudioInput?: string;
  readonly videoInputDevices: readonly MediaDevice[];
  readonly selectedVideoInput?: string;
}): React.JSX.Element {
  return (
    <>
      {showMicrophone ? (
        <button type="button" className="chalk-sheet-row" aria-haspopup="dialog" onClick={onOpenMicrophone}>
          <VolumeHighIcon />
          <span className="chalk-sheet-label-text">Microphone and speaker</span>
          <DeviceValue devices={audioInputDevices} selectedDeviceId={selectedAudioInput} />
        </button>
      ) : null}
      {showCamera ? (
        <button type="button" className="chalk-sheet-row" aria-haspopup="dialog" onClick={onOpenCamera}>
          <MediaGlyph kind="cam" slashed={false} busy={false} />
          <span className="chalk-sheet-label-text">Camera</span>
          <DeviceValue devices={videoInputDevices} selectedDeviceId={selectedVideoInput} />
        </button>
      ) : null}
    </>
  );
}

/** The Leave control, shown only when the call can be left from the dock. */
function DockLeave({ show, onLeft, onEndForEveryone }: { readonly show: boolean; readonly onLeft: ControlBarSurfaceProps["onLeft"]; readonly onEndForEveryone: ControlBarSurfaceProps["onEndForEveryone"] }): React.JSX.Element | null {
  if (!show) return null;
  return (
    <LeaveMenu
      onLeave={onLeft}
      onEndForEveryone={onEndForEveryone}
      renderButton={(buttonProps) => (
        <ChalkIconButton {...buttonProps} size="lg" tone="danger" className="chalk-shell-leave" aria-label="Leave call">
          <ShellIcon name="hang" />
        </ChalkIconButton>
      )}
    />
  );
}
/** A standalone dock has no call toast stack, so its media notice or command failure gets one of its own, dismissible until the message changes. Inside a call (`onCommandError` set) the call's own stack shows both, above the dock. */
function ControlBarNotice({ message }: { readonly message: string | undefined }): React.JSX.Element | null {
  const [dismissed, setDismissed] = useState<string | undefined>(undefined);
  if (!message || message === dismissed) return null;
  const toasts: Toast[] = [{ id: "control-bar-notice", type: "error", duration: Infinity, message }];
  return <ToastStack toasts={toasts} onDismiss={() => setDismissed(message)} />;
}
export function ControlBar(props: ControlBarProps): React.JSX.Element {
  const { surfaceProps, commandError, commandSource, commandAction, mediaNotice, requestingDevice, cardUnavailable } = useConnectedControlBarBehavior(props);
  const failure = !props.onCommandError && commandError && (cardUnavailable || !isDeviceAccessFailure(commandError, commandSource)) ? commandFailureMessage(commandError, commandSource, commandAction) : undefined;
  return (
    <>
      <ControlBarSurface {...surfaceProps} helperInstallUrl={props.helperInstallUrl} />
      {props.onCommandError ? null : <ControlBarNotice message={mediaNotice ?? failure} />}
      {requestingDevice ? (
        <Suspense fallback={null}>
          <LazyDeviceAccessWaiting device={requestingDevice} />
        </Suspense>
      ) : null}
    </>
  );
}
