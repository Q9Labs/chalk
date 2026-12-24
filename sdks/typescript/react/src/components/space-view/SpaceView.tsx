"use client";
import { commandFailure, type MediaCommandSource, type MediaCommandAction } from "../control-bar/command-failure";
import { isDeviceAccessFailure } from "../device-access/model";
import { DeviceAccessProvider, useDeviceAccess } from "../device-access/useDeviceAccess";
import { mediaToggleTarget } from "../control-bar/media-toggle";
import { callLimitMessage, type ChalkWhiteboardView, type ChatUploadFile, type ClientFailure } from "@q9labsai/chalk-client";
import React, { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { useCan, useCanDrawWhiteboard, useConnection, useMedia, useOffline, useParticipants, usePresenting, useRecording, useSelf, useSpaceClient } from "../../bindings/hooks";
import { callDiagnostics } from "../space-header/call-diagnostics";
import { useEpisodeDuration } from "../../internal/useEpisodeDuration";
import { useIsMobile, usePrefersReducedMotion } from "@q9labsai/chalk-whiteboard/media-query";
import { useSoundsSetting } from "../../internal/useSoundsSetting";
import { useSoundCues } from "../../internal/useSoundCues";
import { toVideoParticipants } from "../../selectors/space-selectors";
import { AudioOutput } from "../audio-output/AudioOutput";
import { AdmissionPanel } from "../admission-panel/AdmissionPanel";
import { ParticipantsPanel } from "../participants-panel/ParticipantsPanel";
import { useHandOrder } from "../../internal/useHandOrder";
import { ChatPanel } from "../composite/ChatPanel";
import { ControlBar } from "../control-bar/ControlBar";
import { failedMediaNotice } from "../control-bar/control-bar-behavior";
import { ParticipantVolumeProvider } from "../participants-panel/participant-volume-context";
import { reconnectedToast } from "../connection-status/ConnectionStatus";
import { LiveConnectionStatus } from "../connection-status/LiveConnectionStatus";
import { RECONNECT_NOTICE_MS, useConnectionPhase } from "../connection-status/use-connection-phase";
import { FrozenFramesContext } from "../participant-tile/useFrozenFrame";
import { CallLimboContext } from "../../internal/call-limbo-context";
import { useTrueFor } from "../../internal/useTrueFor";
import { useHeldWhile } from "../../internal/useHeldWhile";
import { useSeenConnected } from "../../internal/useSeenConnected";
import { useMediaNotice } from "./useMediaNotice";
import { useMicrophoneNotice } from "./useMicrophoneNotice";
import { useBoardNotices } from "./useBoardNotices";
import { useCallCountdown } from "./useCallCountdown";
import { useAnnotationHelperInstall } from "../screen-annotation/use-annotation-helper-install";
import { useHostControls } from "./useHostControls";
import { FocusNotice, FocusOwnStatus } from "../focus/FocusOwnStatus";
import { FOCUS_COPY } from "../focus/focus-copy";
import { useCallToasts } from "../toast-stack/useCallToasts";
import { useCallLink } from "../call-limbo/useCallLink";
import { mediaFailureToast } from "../toast-stack/call-events";
import { blockedAudioPlaybackToasts } from "../toast-stack/audio-playback-toast";
import { ToastStack, type Toast } from "../toast-stack/ToastStack";
import { DocumentActionsContext, NO_DOCUMENT_ACTIONS } from "../stage/document-actions";
import { useFilePresenting } from "./use-file-presenting";
import { spaceViewControlBarButtons } from "./control-bar-buttons";
import { spaceViewControlBarActions } from "./control-bar-actions";
import { spaceViewStageSlots } from "./space-view-stage-overlay";
import { MediaRequestDialog } from "../media-request-dialog/MediaRequestDialog";
import { NoticeButton } from "../toast-stack/NoticeButton";
import { BoardToastContext } from "@q9labsai/chalk-whiteboard/react";
import { CallCard } from "../call-card/CallCard";
import { SpacePresentation } from "./SpacePresentation";
import { SpaceStage, type StageScreenAnnotation } from "../stage/SpaceStage";
import { DRAWER_EXIT_MS, useDrawerPresence } from "./useDrawerPresence";
import type { WhiteboardViewProps } from "../whiteboard-view/WhiteboardView";
import { toggleCallFullscreen } from "./call-fullscreen";
import { TimeLimitCard, TimeLimitChip } from "../time-limit/TimeLimitCard";
import { useSpaceViewPopOut } from "../call-pop-out/useSpaceViewPopOut";

// The knock notice is not needed to start a call, so it loads when the first request arrives.
const KnockNotice = lazy(() => import("../admission-panel/KnockNotice").then((module) => ({ default: module.KnockNotice })));

export type SpacePanel = "chat" | "participants" | "admission";

export interface SpaceViewFeatures {
  readonly chat?: boolean;
  readonly participants?: boolean;
  readonly admission?: boolean;
  readonly screenShare?: boolean;
  readonly recording?: boolean;
  readonly whiteboard?: boolean;
  readonly reactions?: boolean;
  readonly handRaise?: boolean;
  /** Join / leave / message / hand-raise / reaction cues. */
  readonly sounds?: boolean;
}

export interface SpaceViewWhiteboard {
  readonly isOpen: boolean;
  readonly presenterId?: string | null;
  readonly props: WhiteboardViewProps;
  /** Shares this person's board view so others can follow it; answers false when the board service can't. */
  readonly sendView?: (view: ChalkWhiteboardView) => boolean;
}

export interface SpaceViewProps {
  readonly timeLimit?: {
    readonly message: string;
    /**
     * The bar's button. Set `addsTime` when it extends the call: only then does a closed bar leave a chip by the timer and
     * the pop-out window offer it, so a button that leaves the call, such as a sign-up link, stays on the bar alone.
     */
    readonly action?: { readonly label: string; readonly onClick: () => void; readonly addsTime?: boolean };
  };
  readonly colorScheme?: "light" | "dark";
  readonly onColorSchemeChange?: (colorScheme: "light" | "dark") => void;
  readonly spaceName: string;
  readonly shareUrl?: string;
  readonly callLinkOpen?: boolean;
  readonly onCallLinkToggle?: () => void;
  readonly onReportProblem?: import("../space-header/SpaceHeader").SpaceHeaderProps["onReportProblem"];
  readonly reportUnavailableReason?: string;
  readonly onOpenReportProblem?: () => void;
  readonly inviteLink?: string;
  readonly pickChatFiles?: () => Promise<readonly ChatUploadFile[]>;
  readonly stageBackground?: boolean;
  /** Initial layout without a handler; controlled layout when onLayoutChange is supplied. */
  readonly layout?: "grid" | "focus";
  readonly onLayoutChange?: (layout: "grid" | "focus") => void;
  readonly initialPanel?: SpacePanel | null;
  readonly features?: SpaceViewFeatures;
  readonly generatedAvatars?: boolean;
  readonly commandError?: string | ClientFailure;
  readonly commandSource?: MediaCommandSource;
  readonly commandAction?: MediaCommandAction;
  readonly onDismissCommandError?: () => void;
  readonly onToggleWhiteboard?: () => void;
  readonly whiteboard?: SpaceViewWhiteboard;
  readonly screenAnnotation?: StageScreenAnnotation;
  /** Rejoin after the call could not be recovered; the failed card offers it. */
  readonly onRejoin?: () => void;
  readonly overlay?: React.ReactNode;
  readonly onLeft?: () => void | Promise<void>;
  readonly onEndEpisode?: () => void | Promise<void>;
  readonly className?: string;
}

export function SpaceView({
  timeLimit,
  colorScheme = "dark",
  onColorSchemeChange,
  spaceName,
  shareUrl,
  callLinkOpen,
  onCallLinkToggle,
  onReportProblem,
  reportUnavailableReason,
  onOpenReportProblem,
  inviteLink,
  pickChatFiles,
  stageBackground = true,
  layout: controlledLayout,
  onLayoutChange,
  initialPanel = null,
  features,
  generatedAvatars = true,
  commandError: externalCommandError,
  commandSource: externalCommandSource,
  commandAction: externalCommandAction,
  onDismissCommandError,
  onToggleWhiteboard,
  whiteboard,
  screenAnnotation,
  onRejoin,
  overlay,
  onLeft,
  onEndEpisode,
  className,
}: SpaceViewProps): React.JSX.Element {
  const phone = useIsMobile();
  const helperInstallUrl = useAnnotationHelperInstall(screenAnnotation);
  const effectiveShareUrl = inviteLink ?? shareUrl;
  const callToasts = useCallToasts();
  const [soundsEnabled] = useSoundsSetting();
  const client = useSpaceClient();
  const connection = useConnection();
  const connectionPhase = useConnectionPhase(connection.status, connection.serverDrain);
  // A lost connection clears the roster and the tracks, so the call behind the failure card keeps what it last showed.
  const connectionLost = connectionPhase.kind === "failed";
  const limbo = useTrueFor(connectionPhase.kind === "reconnecting", RECONNECT_NOTICE_MS) || connectionLost;
  const live = connection.status === "live" && !limbo;
  const self = useHeldWhile(useSelf(), connectionLost);
  const participantsSlice = useHeldWhile(useParticipants(), connectionLost);
  const media = useHeldWhile(useMedia(), connectionLost);
  const microphoneNotice = useMicrophoneNotice(connection.status, media.local.microphone);
  const mediaRequest = media.incomingRequests[0];
  const offline = useOffline();
  const [dismissedOfflineNotice, setDismissedOfflineNotice] = useState<string | null>(null);
  const offlineNotice = offline.notice && offline.notice !== dismissedOfflineNotice ? offline.notice : null;
  const recording = useRecording();
  const canPublishScreen = useCan("publishScreen");
  const canSendReaction = useCan("sendReaction");
  const canRaiseHand = useCan("raiseHand");
  const canDrawWhiteboard = useCanDrawWhiteboard();
  const { canManageAdmission, hostHeader } = useHostControls(participantsSlice, self.participantId);
  const callLink = useCallLink(participantsSlice.roster.length <= 1, live, canManageAdmission);
  const canManageRecording = useCan("manageRecording");
  const episodeDuration = useEpisodeDuration();
  // The last two warnings chime too, so a host presenting from another tab hears the call is about to end.
  const { countdown, limitWarning, dismissLimitWarning } = useCallCountdown(connection.episode?.deadline, (minutes) => {
    if (minutes !== 10) playSound("time-limit");
  });
  const [uncontrolledLayout, setUncontrolledLayout] = useState<"grid" | "focus">(controlledLayout ?? "focus");
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [activePanel, setActivePanel] = useState<SpacePanel | null>(initialPanel);
  const [hiddenKnocks, setHiddenKnocks] = useState<ReadonlySet<string>>(new Set());
  const handOrders = useHandOrder(useMemo(() => participantsSlice.roster.filter((person) => person.handRaised).map((person) => person.participantId), [participantsSlice.roster]));
  const [previousInitialPanel, setPreviousInitialPanel] = useState(initialPanel);
  if (previousInitialPanel !== initialPanel) {
    setPreviousInitialPanel(initialPanel);
    setActivePanel(initialPanel);
  }
  const [isReactionPickerOpen, setReactionPickerOpen] = useState(false);
  const presenting = usePresenting();
  // The tray unmounts when the call leaves live, so its open flag must not survive to the next live call.
  if (isReactionPickerOpen && connection.status !== "live") setReactionPickerOpen(false);
  const [commandError, setCommandError] = useState<string | ClientFailure | null>(null);
  const [commandSource, setCommandSource] = useState<MediaCommandSource>();
  const [commandAction, setCommandAction] = useState<MediaCommandAction>();
  const [retryCommand, setRetryCommand] = useState<() => Promise<unknown>>();
  const onCommandError = (failure: ClientFailure | string | null, source?: MediaCommandSource, mediaSource?: MediaCommandSource, action?: MediaCommandAction, command?: () => Promise<unknown>) => {
    if (!failure && commandError && typeof commandError === "object") callToasts.dismissFailure(commandError.code);
    setCommandError(failure);
    setCommandSource(mediaSource ?? source);
    setCommandAction(action);
    setRetryCommand(() => command);
    if (failure && typeof failure !== "string") playSound("error", failure);
  };
  const layout = onLayoutChange ? (controlledLayout ?? uncontrolledLayout) : uncontrolledLayout;
  const feature = (name: keyof SpaceViewFeatures) => features?.[name] !== false;
  const localId = self.participantId ?? "local";
  const filePresenting = useFilePresenting({
    client,
    notify: callToasts.notify,
    live: connection.status === "live",
    chatOpen: activePanel === "chat",
    chatEnabled: feature("chat"),
    presentingAvailable: presenting.available,
    formats: presenting.formats,
    documents: presenting.documents,
    selfId: self.participantId,
    pickChatFiles,
    openChat: () => setActivePanel("chat"),
  });
  const seenConnected = useSeenConnected(participantsSlice.roster);
  const selfFocus = participantsSlice.roster.find((person) => person.participantId === self.participantId)?.focus;
  const focusFailure = (cause: unknown) => onCommandError(cause instanceof Error ? cause.message : "The Focus action couldn't be completed.");
  const stepAwayActions = selfFocus?.steppedAway
    ? [{ label: FOCUS_COPY.imBack, run: () => void client.focus.return().catch(focusFailure) }]
    : (
        [
          ["reading", FOCUS_COPY.reasons.reading],
          ["notes", FOCUS_COPY.reasons.notes],
          ["break", FOCUS_COPY.reasons.break],
        ] as const
      ).map(([reason, label]) => ({
        label: `${FOCUS_COPY.stepAway} · ${label}`,
        run: () => void client.focus.stepAway(reason).catch(focusFailure),
      }));
  const tiles = useMemo(
    () =>
      toVideoParticipants(participantsSlice.roster, media.remote, localId, self.displayName ?? "You", media.local).map(({ isReconnecting, ...tile }) => ({
        ...tile,
        ...(isReconnecting && seenConnected.has(tile.id) ? { isReconnecting } : {}),
        ...(tile.isLocal && selfFocus ? { focusActions: stepAwayActions } : {}),
        screenShareHasAudio: tile.isLocal ? media.screenShare.hasAudio : participantsSlice.roster.find((person) => person.participantId === tile.id)?.media.screenShareHasAudio,
      })),
    [localId, media.local, media.remote, media.screenShare.hasAudio, participantsSlice.roster, seenConnected, self.displayName, selfFocus, stepAwayActions],
  );
  const buttons = spaceViewControlBarButtons({ features, canPublishScreen, presentingAvailable: presenting.available, canManageRecording, canSendReaction, canDrawWhiteboard });
  const headerLayout = pinnedId ? "focus" : layout;
  const updateLayout = (nextLayout: "grid" | "focus") => {
    if (nextLayout === "grid") setPinnedId(null);
    setUncontrolledLayout(nextLayout);
    onLayoutChange?.(nextLayout);
  };
  const playSound = useSoundCues(feature("sounds") && soundsEnabled);
  const prefersReducedMotion = usePrefersReducedMotion();
  const drawer = useDrawerPresence(activePanel, prefersReducedMotion ? 0 : DRAWER_EXIT_MS);
  const { store: deviceAccess, snapshot: deviceAccessSnapshot } = useDeviceAccess();
  const runCommand = useCallback(
    async (command: () => Promise<unknown>, source?: MediaCommandSource, action?: MediaCommandAction) => {
      try {
        await command();
        if (source && source !== "speaker") deviceAccess.clear(source);
        setCommandError(null);
        setCommandSource(undefined);
        setCommandAction(undefined);
        setRetryCommand(undefined);
      } catch (cause) {
        const failure = commandFailure(cause);
        if (source && source !== "speaker") void deviceAccess.report(source, failure, () => runCommand(command, source, action));
        setCommandError(failure);
        setCommandSource(source);
        setCommandAction(action);
        setRetryCommand(() => command);
      }
    },
    [deviceAccess],
  );
  const leaveCall = onLeft ? () => void runCommand(async () => onLeft()) : undefined;
  const endCallForEveryone = onEndEpisode ? () => void runCommand(async () => onEndEpisode()) : undefined;
  const displayedCommandError = externalCommandError ?? commandError;
  const displayedCommandSource = externalCommandError != null ? externalCommandSource : commandSource;
  const retryMedia = async () => {
    if (!retryCommand) return;
    try {
      await retryCommand();
      onCommandError(null);
    } catch (cause) {
      onCommandError(commandFailure(cause), commandSource, commandSource, commandAction, retryCommand);
    }
  };
  const shownFailure = typeof displayedCommandError === "object" ? displayedCommandError : null;
  const failureAction = externalCommandError != null ? externalCommandAction : commandAction;
  // A refused microphone, camera or screen share that the dock ran is shown by the access card on its button, not as a toast. A failure a caller passes in has no card.
  const mappedFailure =
    externalCommandError == null && !deviceAccessSnapshot.unavailable && shownFailure && isDeviceAccessFailure(shownFailure, displayedCommandSource)
      ? null
      : mediaFailureToast(shownFailure, displayedCommandSource, failureAction, externalCommandError == null && retryCommand ? () => void retryMedia() : undefined);
  const commandToasts: Toast[] = mappedFailure ? [{ id: "space-command-error", ...mappedFailure }] : typeof displayedCommandError === "string" ? [{ id: "space-command-error", message: displayedCommandError, type: "error" }] : [];
  const { boardToasts, showBoardToast, dismissBoardToast } = useBoardNotices(whiteboard?.isOpen);
  const dismissCommandError = () => {
    if (commandError && typeof commandError === "object") callToasts.dismissFailure(commandError.code);
    setCommandError(null);
    onDismissCommandError?.();
  };
  const mediaNotice = useMediaNotice(failedMediaNotice(media.local, deviceAccessSnapshot.issues), (device) => void runCommand(() => (device === "microphone" ? client.media.setMicrophoneEnabled(true) : client.media.setCameraEnabled(true)), device, "start"));
  // Ten minutes out is a notice; the last five minutes are a card under the header that stays until closed or time is added.
  const limitSeconds = countdown.seconds !== null && countdown.seconds > 0 ? countdown.seconds : null;
  const limitCard = limitWarning && limitWarning.minutes !== 10 && limitSeconds !== null ? limitSeconds : null;
  // A host who closes the bar keeps a small chip beside the timer that adds time, so closing it is never a dead end.
  const addTime = timeLimit?.action?.addsTime ? timeLimit.action : undefined;
  const limitChip = !limitWarning && limitSeconds !== null && limitSeconds <= 300 && addTime ? limitSeconds : null;
  const limitToast: Toast[] = limitWarning?.minutes === 10 ? [{ id: limitWarning.id, type: "warning", duration: Infinity, message: `${callLimitMessage(limitWarning.minutes)} ${timeLimit?.message ?? "This call is reaching its time limit."}`, action: timeLimit?.action }] : [];
  const audioPlaybackToasts = blockedAudioPlaybackToasts(media.audioPlayback.blocked, () => void client.media.resumeAudioPlayback().catch(() => undefined));
  const toasts: Toast[] = [
    ...limitToast,
    ...callToasts.toasts.filter((toast) => !(typeof displayedCommandError === "object" && displayedCommandError && toast.failureCode === displayedCommandError.code)),
    ...(whiteboard?.isOpen ? boardToasts : []),
    ...commandToasts,
    ...mediaNotice.toasts,
    ...(connectionPhase.kind === "reconnected" ? [reconnectedToast(connectionPhase.awayMs)] : []),
    ...(offlineNotice ? [{ id: "offline-notice", message: offlineNotice }] : []),
    ...microphoneNotice.toasts,
    ...audioPlaybackToasts,
  ];
  const dismissToast = (id: string) => {
    if (id.startsWith("time-limit-")) dismissLimitWarning();
    else if (id === "space-command-error") dismissCommandError();
    else if (id === "offline-notice") setDismissedOfflineNotice(offline.notice ?? null);
    else if (id === microphoneNotice.id) microphoneNotice.dismiss();
    else if (id === mediaNotice.id) mediaNotice.dismiss();
    else if (id.startsWith("board-")) dismissBoardToast(id);
    else callToasts.dismiss(id);
  };
  const [foldedNotices, setFoldedNotices] = useState<readonly string[]>([]);
  const microphoneTarget = mediaToggleTarget(media.local.microphone.state, connection.status === "live");
  const cameraTarget = mediaToggleTarget(media.local.camera.state, connection.status === "live");
  const folded = toasts.filter((toast) => foldedNotices.includes(toast.id));
  const popOut = useSpaceViewPopOut({
    live,
    colorScheme,
    tiles,
    pinnedId,
    generatedAvatars,
    onLeave: leaveCall,
    reactionsEnabled: feature("reactions"),
    handRaiseEnabled: feature("handRaise"),
    runCommand,
    timeLimit: limitSeconds !== null && limitSeconds <= 300 ? { seconds: limitSeconds, action: addTime } : undefined,
  });
  return (
    <ParticipantVolumeProvider>
      <BoardToastContext.Provider value={showBoardToast}>
        <FrozenFramesContext.Provider value={connectionPhase.kind === "reconnecting" || connectionPhase.kind === "failed"}>
          <CallLimboContext.Provider value={limbo}>
            <DocumentActionsContext.Provider value={buttons.includes("presenting") ? filePresenting.documentActions : NO_DOCUMENT_ACTIONS}>
              <SpacePresentation
                connectionTrouble={connectionPhase.kind === "failed" ? "lost" : connectionPhase.kind === "reconnecting" ? "reconnecting" : undefined}
                colorScheme={colorScheme}
                stageBackground={stageBackground}
                header={{
                  colorScheme,
                  onColorSchemeChange,
                  spaceName,
                  people: participantsSlice.roster,
                  onTogglePeople: feature("participants") ? () => setActivePanel((current) => (current === "participants" ? null : "participants")) : undefined,
                  ...hostHeader,
                  shareUrl: effectiveShareUrl,
                  callLinkOpen: (callLinkOpen ?? callLink.open) && live,
                  onCallLinkToggle: onCallLinkToggle ?? callLink.toggle,
                  onReportProblem,
                  onOpenReportProblem,
                  reportUnavailableReason,
                  diagnostics: callDiagnostics(connection, media),
                  network: { live: connection.status === "live", samples: media.callStats, link: media.link },
                  videoOn: media.local.camera.state === "enabled",
                  onTurnOffVideo: () => void runCommand(() => client.media.setCameraEnabled(false), "camera", "stop"),
                  shortcuts: {
                    isMuted: media.local.microphone.state !== "enabled",
                    onToggleMute: microphoneTarget === undefined ? undefined : () => void runCommand(() => client.media.setMicrophoneEnabled(microphoneTarget), "microphone", microphoneTarget ? "start" : "stop"),
                    onToggleVideo: cameraTarget === undefined ? undefined : () => void runCommand(() => client.media.setCameraEnabled(cameraTarget), "camera", cameraTarget ? "start" : "stop"),
                    onToggleHand: feature("handRaise") && canRaiseHand ? () => void runCommand(() => (self.handRaised ? client.participants.lowerHand() : client.participants.raiseHand())) : undefined,
                    onToggleChat: feature("chat") ? () => setActivePanel((current) => (current === "chat" ? null : "chat")) : undefined,
                    onTogglePeople: feature("participants") ? () => setActivePanel((current) => (current === "participants" ? null : "participants")) : undefined,
                    onToggleLayout: () => updateLayout(headerLayout === "grid" ? "focus" : "grid"),
                    onToggleFullscreen: toggleCallFullscreen,
                    onClosePanel: () => setActivePanel(null),
                    onPushToTalk: (enabled) => {
                      if (enabled && connection.status !== "live") return;
                      void runCommand(() => client.media.setMicrophoneEnabled(enabled), "microphone", enabled ? "start" : "stop");
                    },
                  },
                  duration: episodeDuration,
                  timeLeft: countdown.seconds,
                  timeControl: limitChip !== null && addTime ? <TimeLimitChip seconds={limitChip} action={addTime} /> : undefined,
                  isRecording: recording.current?.status === "recording",
                  layout: headerLayout,
                  onLayoutChange: updateLayout,
                  popOut: popOut.header,
                  notices:
                    selfFocus || folded.length ? (
                      <>
                        {selfFocus ? <FocusOwnStatus focus={selfFocus} /> : null}
                        {folded.length ? <NoticeButton toasts={folded} onDismiss={dismissToast} /> : null}
                      </>
                    ) : undefined,
                }}
                stage={
                  <SpaceStage
                    pinnedId={pinnedId}
                    onPinnedChange={setPinnedId}
                    tiles={tiles}
                    layout={layout}
                    onLayoutChange={updateLayout}
                    generatedAvatars={generatedAvatars}
                    whiteboard={whiteboard}
                    onCloseBoard={whiteboard?.isOpen ? onToggleWhiteboard : undefined}
                    colorScheme={colorScheme}
                    onOverflowClick={feature("participants") ? () => setActivePanel("participants") : undefined}
                    shareCapture={media.screenShare.capture}
                    screenAnnotation={screenAnnotation}
                    onStopSharing={async () => {
                      await client.media.setScreenShareEnabled(false);
                    }}
                    onChangeShare={
                      connection.status === "live"
                        ? async (options) => {
                            await client.media.setScreenShareEnabled(true, options);
                          }
                        : undefined
                    }
                    className="h-full"
                  />
                }
                controls={
                  <DeviceAccessProvider value={deviceAccess}>
                    <ControlBar
                      density="comfortable"
                      layout={layout}
                      onLayoutChange={updateLayout}
                      buttons={buttons}
                      microphonePicker={microphoneNotice.picker}
                      helperInstallUrl={helperInstallUrl}
                      activePanel={activePanel === "chat" || activePanel === "participants" ? activePanel : null}
                      onToggleChat={() => setActivePanel((current) => (current === "chat" ? null : "chat"))}
                      onToggleParticipants={() => setActivePanel((current) => (current === "participants" ? null : "participants"))}
                      presentHint={filePresenting.presentHint}
                      {...spaceViewControlBarActions({ choosePresentFiles: filePresenting.choosePresentFiles, setReactionPickerOpen, documents: presenting.documents, selfId: self.participantId, buttons, showItem: setPinnedId, toggleBoard: onToggleWhiteboard, whiteboardOpen: whiteboard?.isOpen })}
                      reactionsOpen={isReactionPickerOpen}
                      onCommandError={onCommandError}
                      onLeaveRequest={leaveCall}
                      onEndForEveryone={endCallForEveryone}
                    />
                  </DeviceAccessProvider>
                }
                {...spaceViewStageSlots({
                  ...filePresenting,
                  reactionsEnabled: feature("reactions"),
                  canSendReaction,
                  live: connection.status === "live",
                  handRaiseEnabled: feature("handRaise"),
                  canRaiseHand,
                  isHandRaised: self.handRaised,
                  onToggleHandRaise: () => void runCommand(() => (self.handRaised ? client.participants.lowerHand() : client.participants.raiseHand())),
                  reactionPickerOpen: isReactionPickerOpen,
                  onReactionPickerClose: () => setReactionPickerOpen(false),
                  onSelectReaction: (reaction) => void runCommand(() => client.reactions.send(reaction)),
                })}
                sidebar={
                  <CallCard state={drawer.state} panel={drawer.panel} onPanelChange={setActivePanel} peopleCount={participantsSlice.roster.length} participantsEnabled={feature("participants")} chatEnabled={feature("chat")} onClose={() => setActivePanel(null)}>
                    {drawer.panel === "chat" && feature("chat") ? <ChatPanel variant="mobile" generatedAvatars={generatedAvatars} onClose={() => setActivePanel(null)} pickChatFiles={pickChatFiles} droppedFiles={filePresenting.chatDrop} onDroppedFilesChange={filePresenting.updateChatDrop} /> : null}
                    {drawer.panel === "participants" && feature("participants") ? (
                      <ParticipantsPanel
                        onParticipantClick={(id) => {
                          setPinnedId((current) => (current === id ? null : id));
                          if (phone) setActivePanel(null);
                        }}
                        variant="mobile"
                        handOrders={handOrders}
                        admissionEnabled={feature("admission")}
                        generatedAvatars={generatedAvatars}
                        onCommandError={onCommandError}
                        onClose={() => setActivePanel(null)}
                      />
                    ) : null}
                    {drawer.panel === "admission" && feature("admission") ? (
                      <Suspense fallback={null}>
                        <AdmissionPanel className="h-full w-full rounded-none shadow-none" onClose={() => setActivePanel(null)} />
                      </Suspense>
                    ) : null}
                  </CallCard>
                }
                toasts={
                  <ToastStack toasts={toasts} onDismiss={dismissToast} onFold={setFoldedNotices}>
                    {mediaRequest ? (
                      <MediaRequestDialog
                        request={mediaRequest}
                        onDecline={() => void runCommand(() => client.media.declineRequest(mediaRequest.requestId), mediaRequest.kind === "start_camera" ? "camera" : "microphone", "request")}
                        onAllow={() => void runCommand(() => client.media.acceptRequest(mediaRequest.requestId), mediaRequest.kind === "start_camera" ? "camera" : "microphone", "request")}
                      />
                    ) : null}
                  </ToastStack>
                }
                mediaOutput={<AudioOutput />}
                overlays={
                  <>
                    <LiveConnectionStatus phase={connectionPhase} onRejoin={onRejoin} onLeave={leaveCall} onReportProblem={onReportProblem && !reportUnavailableReason ? onOpenReportProblem : undefined} />
                    <FocusNotice focus={selfFocus} />
                    {limitCard !== null ? <TimeLimitCard seconds={limitCard} message={timeLimit?.message ?? "This call is reaching its time limit."} action={timeLimit?.action} onDismiss={dismissLimitWarning} /> : null}
                    {feature("admission") && canManageAdmission && participantsSlice.admissionQueue.length > 0 && activePanel !== "participants" ? (
                      <Suspense fallback={null}>
                        <KnockNotice hiddenIds={hiddenKnocks} onReview={() => setActivePanel(feature("participants") ? "participants" : "admission")} onHide={(ids) => setHiddenKnocks((current) => new Set([...current, ...ids]))} />
                      </Suspense>
                    ) : null}
                    {overlay}
                    {popOut.window}
                  </>
                }
                className={className}
              />
            </DocumentActionsContext.Provider>
          </CallLimboContext.Provider>
        </FrozenFramesContext.Provider>
      </BoardToastContext.Provider>
    </ParticipantVolumeProvider>
  );
}
