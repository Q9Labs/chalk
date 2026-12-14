"use client";
import { CallLimbo } from "../call-limbo/CallLimbo";
import { createSpaceClient, type ChatUploadFile, type GetAccess, type JoinOptions, type SpaceClient } from "@q9labsai/chalk-client";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type JSX } from "react";
import { ChalkProvider } from "../../bindings/context";
import { useConnection, useMedia, useRecording, useSpaceClient } from "../../bindings/hooks";
import { chalkThemeStyle, type ChalkColorScheme, type ChalkTheme } from "../../theme";
import type { SpaceViewProps } from "../space-view/SpaceView";
import { SpaceSurface } from "./SpaceSurface";
import { StatusSurface, statusFailure } from "./StatusSurface";
import { reportDiagnostics } from "./report-diagnostics";
import type { SpaceEventCallbacks } from "./space-event-callbacks";
import { CallDialog } from "../space-header/CallDialog";
import type { ScreenAnnotationSetup } from "../screen-annotation/model";
import { ShellStyles } from "../control-bar/ShellStyles";
export type SpaceLayout = "focus" | "grid";
export type ChalkFeatures = {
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
};
type SpaceIntegration =
  | {
      readonly client: SpaceClient;
      readonly space?: never;
      readonly getAccess?: never;
    }
  | {
      readonly client?: never;
      readonly space: string;
      readonly getAccess: GetAccess;
    };
export type ChalkProps = SpaceIntegration &
  SpaceEventCallbacks & {
    readonly defaults?: Pick<JoinOptions, "microphone" | "camera" | "microphoneDeviceId" | "cameraDeviceId" | "speakerDeviceId">;
    readonly displayName?: string;
    readonly features?: ChalkFeatures;
    /** Enables annotation UI only on an exactly matched, negotiated screen publication. */
    readonly screenAnnotation?: ScreenAnnotationSetup;
    readonly theme?: ChalkTheme;
    readonly shareUrl?: string;
    readonly onReportProblem?: import("../space-header/SpaceHeader").SpaceHeaderProps["onReportProblem"];
    /** Opens an app-owned dialog that can outlive this call view. */
    readonly onOpenReportProblem?: () => void;
    /** Hides new report actions and disables Send without discarding an open report. */
    readonly reportUnavailableReason?: string;
    readonly onColorSchemeChange?: (colorScheme: ChalkColorScheme) => void;
    readonly pickChatFiles?: () => Promise<readonly ChatUploadFile[]>;
    readonly spaceName?: string;
    readonly inviteLink?: string;
    /** Pass false when the app has already shown the invite link, so the call menu doesn't open by itself for a host who is alone at call start. */
    readonly callLinkOpen?: boolean;
    /** Initial layout without a handler; controlled layout when onLayoutChange is supplied. */
    readonly layout?: SpaceLayout;
    readonly onLayoutChange?: (layout: SpaceLayout) => void;
    /** Rejoin on the page shown after leaving. Defaults to joining again with the same settings. */
    readonly onRejoin?: () => void;
    /** Home on the pages shown after the call. Without it the page has no Home action. */
    readonly onHome?: () => void;
    /** App-owned warning copy and actions for a call's duration limit. */
    readonly timeLimit?: SpaceViewProps["timeLimit"] & {
      readonly endAction?: { readonly label: string; readonly onClick: () => void };
    };
    /** Host-provided terminal reason when the transport cannot distinguish it. */
    readonly terminalState?: "removed" | "full" | "elsewhere";
  };
/** A call that could not be recovered stays on screen, dimmed, with a card that offers a way back. */
const keepsCallOnFailure = (code: string | undefined): boolean => code === "connection.sync_recovery_exhausted";

export function Chalk(props: ChalkProps): JSX.Element {
  const [localColorScheme, setLocalColorScheme] = useState<ChalkColorScheme>("dark");
  const colorScheme = props.theme?.colorScheme ?? localColorScheme;
  const changeColorScheme = (next: ChalkColorScheme) => {
    setLocalColorScheme(next);
    props.onColorSchemeChange?.(next);
  };
  const [reportOpen, setReportOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const openReport =
    props.onReportProblem && !props.reportUnavailableReason
      ? () => {
          if (props.onOpenReportProblem) props.onOpenReportProblem();
          else setReportOpen(true);
        }
      : undefined;
  const suppliedClient = props.client;
  const getAccessRef = useRef(props.getAccess);
  getAccessRef.current = props.getAccess;
  const getLatestAccess = useCallback<GetAccess>((context) => {
    const latestGetAccess = getAccessRef.current;
    if (!latestGetAccess) return Promise.reject(new Error("Chalk cannot refresh access after getAccess was removed."));
    return latestGetAccess(context);
  }, []);
  const ownedClient = useMemo(() => {
    if (suppliedClient) return null;
    if (!props.space || !getAccessRef.current) throw new Error("Chalk requires either client or both space and getAccess.");
    return createSpaceClient({ space: props.space, getAccess: getLatestAccess });
  }, [getLatestAccess, props.space, suppliedClient]);
  const client = suppliedClient ?? ownedClient!;
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Leave and dispose only the client created by this component when ownership ends.
  useEffect(() => {
    if (!ownedClient) return;
    return () => {
      void ownedClient.close();
    };
  }, [ownedClient]);
  return (
    <>
      <div ref={container} data-chalk data-chalk-theme={colorScheme} className="chalk-root h-full min-h-0 w-full" style={chalkThemeStyle(props.theme, colorScheme)}>
        <ChalkProvider client={client}>
          <SpaceExperience {...props} theme={{ ...props.theme, colorScheme }} onColorSchemeChange={changeColorScheme} resolvedColorScheme={colorScheme} onOpenReport={openReport} />
          {props.onReportProblem && !props.onOpenReportProblem ? (
            <>
              <ShellStyles />
              <ChalkReportDialog
                open={reportOpen}
                onClose={() => setReportOpen(false)}
                onReportProblem={props.onReportProblem}
                unavailableReason={props.reportUnavailableReason}
                diagnostics={reportDiagnostics(props.spaceName ?? props.space ?? "Call", client.getSnapshot().connection)}
                focusScope={container}
              />
            </>
          ) : null}
        </ChalkProvider>
      </div>
    </>
  );
}
function SpaceExperience(
  props: ChalkProps & {
    readonly resolvedColorScheme: ChalkColorScheme;
    readonly onOpenReport?: () => void;
  },
): JSX.Element {
  const client = useSpaceClient();
  const connection = useConnection();
  const recorded = useRecording().current?.status === "recording";
  const previousStatus = useRef(connection.status);
  const hasObservedStatus = useRef(false);
  const autoJoinAttempted = useRef(false);
  const [previousClient, setPreviousClient] = useState(client);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [retryPending, setRetryPending] = useState(false);
  const [episodeEnded, setEpisodeEnded] = useState(false);
  const [handledTerminal, setHandledTerminal] = useState<ChalkProps["terminalState"]>(undefined);
  const [previousTerminal, setPreviousTerminal] = useState(props.terminalState);
  if (previousTerminal !== props.terminalState) {
    setPreviousTerminal(props.terminalState);
    setHandledTerminal(undefined);
  }
  const spaceName = props.spaceName ?? props.space ?? "Space";
  if (previousClient !== client) {
    setPreviousClient(client);
    setJoinError(null);
    setEpisodeEnded(false);
    previousStatus.current = connection.status;
    hasObservedStatus.current = false;
    autoJoinAttempted.current = false;
  }
  useClientEvents(client, props);
  const join = useCallback(
    async (settings: JoinOptions) => {
      try {
        setJoinError(null);
        await client.join(settings);
      } catch (cause) {
        setJoinError(cause instanceof Error ? cause.message : "Could not enter this Space.");
      }
    },
    [client],
  );
  const retryAutomaticJoin = useCallback(() => {
    autoJoinAttempted.current = true;
    setHandledTerminal(props.terminalState);
    setRetryPending(true);
    void join(defaultJoinOptions(props)).finally(() => setRetryPending(false));
  }, [join, props]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Track episodeEnded events for this client; return the client unsubscribe function.
  useEffect(
    () =>
      client.on("episodeEnded", () => {
        setEpisodeEnded(true);
      }),
    [client],
  );
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Start the automatic join once when the committed client becomes idle; the client owns join cancellation.
  useEffect(() => {
    if (connection.status !== "idle" || autoJoinAttempted.current) return;
    autoJoinAttempted.current = true;
    void join(defaultJoinOptions(props));
  }, [connection.status, join, props.defaults?.camera, props.defaults?.microphone, props.displayName]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [transition] Notify host callbacks of committed connection transitions, excluding reconnects and the initial snapshot.
  useEffect(() => {
    const previous = previousStatus.current;
    if (hasObservedStatus.current) {
      if (connection.status === "live" && previous !== "live" && previous !== "reconnecting") props.onJoined?.();
      if ((connection.status === "leaving" || connection.status === "left") && previous !== "leaving" && previous !== "left") props.onLeft?.();
    }
    previousStatus.current = connection.status;
    hasObservedStatus.current = true;
  }, [connection.status, props.onJoined, props.onLeft]);
  const callName = props.spaceName ?? props.space;
  const statusTheme = { ...props.theme, colorScheme: props.resolvedColorScheme };
  if (props.terminalState && props.terminalState !== handledTerminal) return <StatusSurface phase={props.terminalState} callName={callName} theme={statusTheme} onRejoin={props.onRejoin ?? retryAutomaticJoin} onHome={props.onHome} onReportProblem={props.onOpenReport} retryPending={retryPending} />;
  if (connection.status === "idle")
    return <CallLimbo theme={{ ...props.theme, colorScheme: props.resolvedColorScheme }} recorded={recorded} spaceName={spaceName} message={joinError ?? `Joining ${spaceName}…`} action={joinError ? { label: "Try again", onClick: retryAutomaticJoin, disabled: retryPending } : undefined} />;
  if (connection.status === "joining") return <CallLimbo theme={{ ...props.theme, colorScheme: props.resolvedColorScheme }} recorded={recorded} spaceName={spaceName} {...joiningCopy(spaceName, connection.capacityWait !== undefined)} />;
  if (connection.status === "failed" && connection.lastError?.code === "episode.ended")
    return <StatusSurface phase="episode-ended" callName={callName} episodeEndReason={connection.episodeEndReason} endAction={props.timeLimit?.endAction} theme={statusTheme} onHome={props.onHome} onReportProblem={props.onOpenReport} />;
  if (connection.status === "failed" && !keepsCallOnFailure(connection.lastError?.code)) {
    return (
      <StatusSurface
        phase="failed"
        callName={callName}
        {...statusFailure(connection.lastError)}
        reason={connection.lastError?.code === "access.invalid" ? connection.lastError.message : undefined}
        theme={statusTheme}
        onHome={props.onHome}
        onReportProblem={props.onOpenReport}
        onRetry={retryAutomaticJoin}
        retryPending={retryPending}
      />
    );
  }
  if (connection.status === "leaving" || connection.status === "left")
    return (
      <StatusSurface
        phase={episodeEnded || connection.episodeEnded ? "episode-ended" : connection.timedOut ? "timed-out" : "left"}
        episodeEndReason={connection.episodeEndReason}
        endAction={props.timeLimit?.endAction}
        callName={callName}
        theme={statusTheme}
        onReportProblem={connection.status === "leaving" ? undefined : props.onOpenReport}
        onRejoin={props.onRejoin ?? retryAutomaticJoin}
        rejoinDisabled={connection.status === "leaving" || retryPending}
        onHome={props.onHome}
      />
    );
  return (
    <div className="relative h-full min-h-0">
      <SpaceSurface {...props} spaceName={spaceName} onRetry={retryAutomaticJoin} />
      <CallLimbo overlay active={false} initiallyCovered message="" />
    </div>
  );
}
function defaultJoinOptions(props: ChalkProps): JoinOptions {
  const displayName = props.displayName?.trim();
  return { ...(displayName ? { displayName } : {}), ...props.defaults, microphone: props.defaults?.microphone ?? false, camera: props.defaults?.camera ?? false };
}
function useClientEvents(client: SpaceClient, callbacks: SpaceEventCallbacks): void {
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Forward participantJoined events to the current host callback; unsubscribe on replacement.
  useEffect(() => client.on("participantJoined", (event) => callbacks.onParticipantJoined?.(event)), [callbacks.onParticipantJoined, client]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Forward participantLeft events to the current host callback; unsubscribe on replacement.
  useEffect(() => client.on("participantLeft", (event) => callbacks.onParticipantLeft?.(event)), [callbacks.onParticipantLeft, client]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Forward episodeEnded events to the current host callback; unsubscribe on replacement.
  useEffect(() => client.on("episodeEnded", (event) => callbacks.onEpisodeEnded?.(event)), [callbacks.onEpisodeEnded, client]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Forward screenShareStarted events to the current host callback; unsubscribe on replacement.
  useEffect(() => client.on("screenShareStarted", (event) => callbacks.onScreenShareStarted?.(event)), [callbacks.onScreenShareStarted, client]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Forward screenShareStopped events to the current host callback; unsubscribe on replacement.
  useEffect(() => client.on("screenShareStopped", (event) => callbacks.onScreenShareStopped?.(event)), [callbacks.onScreenShareStopped, client]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Forward client errors to the current host callback; unsubscribe on replacement.
  useEffect(() => client.on("error", (event) => callbacks.onError?.(event)), [callbacks.onError, client]);
}
/** While the call waits for room to start, say it is getting ready rather than leave a join that looks stuck. */
function joiningCopy(spaceName: string, waitingForRoom: boolean): { readonly message: string; readonly detail?: string } {
  return waitingForRoom ? { message: "Getting your call ready…", detail: "This usually takes under a minute." } : { message: `Joining ${spaceName}…` };
}

/** The report dialog inside the call's provider, so the voice note knows whether the call hears the person and records from their chosen microphone. */
function ChalkReportDialog(props: Omit<ComponentProps<typeof CallDialog>, "kind" | "microphoneLiveInCall" | "microphoneId">) {
  const media = useMedia();
  return <CallDialog kind="report" {...props} microphoneLiveInCall={media.local.microphone.state === "enabled"} microphoneId={media.selection.microphone} />;
}
