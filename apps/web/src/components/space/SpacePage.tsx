import { PrivacyNotice } from "../privacy/PrivacyNotice";
import { automaticEntryDecision } from "./browser-autoplay";
import { useTheme } from "../../lib/theme-context";
import { LazyCallLimbo, LazyFailedEntry, warmLimbo } from "./lazy-limbo";
import { arrivalRetryDelayMs, entranceStep, isTerminalArrivalError, preconnect, readSpaceInviteToken, type JoinOptions } from "@q9labsai/chalk-client";
import { listedRememberedDevices, PreJoinStep, readRememberedDevices, unlockAudioOutput, type AudioOutputUnlock, type PreJoinJoinOptions } from "@q9labsai/chalk-react";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { publicAPIBaseURL, publicSyncDirectURL, publicSyncURL, createPublicInviteClient } from "../../lib/chalk-access";
import { getAccount } from "../../lib/account-api";
import { reloadAfterChunkLoadFailure } from "../../lib/chunkReload";
import { takeAfterCallReload } from "../../lib/page-reload";
import { browserSaysOnline, onceOnline } from "../../lib/online";
import { nameFieldIn, readFrameName, removeEntranceFrame } from "../../entrance-boot/entrance-frame";
import type * as CallSurface from "./SpaceCall";
import { OfflineHold } from "./OfflineHold";
import { displayNameStorageKey, savedDisplayName } from "./saved-name";
import { useEntrance } from "./useEntrance";
import { useNetworkHold } from "./useNetworkHold";
import { useLobbyParticipants } from "./useLobbyParticipants";
import { reportCredentialExpiredReason, useProblemReports, useReportCredentialExpired, type ReportProblem } from "../../lib/problem-reports";
import { arriveForEntrance, arrivalEvent, arrivingCopy, leaveArrival, reArrive, readInitialReloadMarker, resumeReloadAdmission, returnToAdmission } from "./arrival";
import { canStart, initialEntrance, pendingRelease, stoppedByNetwork, type ArrivalOutcome, type EndedCall, type Entrance, type JoinedSpace } from "./entrance-machine";
import { entryFailure, neutralSpaceError, resumeFailure } from "./entry-failure";
type WebJoinSettings = Required<Pick<JoinOptions, "displayName" | "microphone" | "camera">> & Pick<JoinOptions, "microphoneDeviceId" | "cameraDeviceId" | "speakerDeviceId">;
const devicesOff = { microphone: false, camera: false };
// A visitor on the lobby or the leave screen usually presses Join within seconds. Sync closes an idle socket after 5 s, so the
// SDK replaces it for this long after the last action: about four short-lived sockets at most, then none.
const LOBBY_KEEP_WARM_MS = 15_000;
/**
 * Opens the API connection and the Sync WebSocket upgrade before Join, so joining skips both. The call UI stays unloaded
 * until Join: the call-performance route budget guards that. Call this again as the visitor acts to extend the window.
 */
function warmCall(): void {
  const apiBaseURL = publicAPIBaseURL();
  preconnect({ baseUrl: apiBaseURL, syncUrl: publicSyncURL(apiBaseURL), syncDirectUrl: publicSyncDirectURL().syncDirectURL, keepWarmMs: LOBBY_KEEP_WARM_MS });
}
let callSurfaceLoad: Promise<typeof CallSurface> | undefined;
/** Loads the call UI and media stack, which a participant needs only once they ask to join. */
function loadCallSurface(): Promise<typeof CallSurface> {
  callSurfaceLoad ??= import("./SpaceCall").catch((cause: unknown) => {
    callSurfaceLoad = undefined;
    throw cause;
  });
  return callSurfaceLoad;
}
type SpacePageProps = {
  readonly slug?: string;
  readonly inviteCode?: string;
  readonly navigatePublicSpace?: (canonicalSlug: string, inviteLink: string) => Promise<void>;
};
export function SpacePage(props: SpacePageProps = {}) {
  const { mode } = useTheme();
  return (
    <div data-chalk data-chalk-theme={mode} className="flex h-dvh min-h-0 w-full flex-col overflow-hidden">
      <div className="mx-auto w-full max-w-5xl shrink-0 px-4">
        <PrivacyNotice overCall />
      </div>
      <div className="relative min-h-0 flex-1">
        <SpaceEntry {...props} />
      </div>
    </div>
  );
}
function SpaceEntry({ slug, inviteCode, navigatePublicSpace = replacePublicSpaceHistory }: SpacePageProps) {
  const { mode } = useTheme();
  const client = useMemo(() => createPublicInviteClient(), []);
  const lobbyParticipants = useLobbyParticipants(client, inviteCode);
  const [reportOpen, setReportOpen] = useState(false);
  const [waitingForRoom, setWaitingForRoom] = useState(false); // the arrival waits while room for the call starts
  const [reportDialog, setReportDialog] = useState<{ send: ReportProblem; diagnostics: string } | null>(null);
  const reportFocusScope = useRef<HTMLDivElement>(null);
  const [reloadMarker] = useState(() => readInitialReloadMarker(slug ?? inviteCode));
  const [automaticName, setAutomaticName] = useState(savedDisplayName);
  const [frameName] = useState(readFrameName);
  // A visitor who already chose devices in this browser skips the device step and joins with those devices, muted and with the camera off.
  const [rememberedDevices] = useState(() => readRememberedDevices());
  const [autoplayEntry] = useState(() => {
    const decision = automaticEntryDecision(Boolean(reloadMarker), automaticName, Boolean(rememberedDevices), takeAfterCallReload());
    if (decision.resume || decision.arrive) warmLimbo();
    return decision;
  });
  const resumeAutomatically = autoplayEntry.resume;
  const rememberedAutoArrival = autoplayEntry.arrive;
  const { entrance, send, latest } = useEntrance(() => initialEntrance({ resuming: resumeAutomatically, stepOpen: !resumeAutomatically && !rememberedAutoArrival }));
  const [displayName, setDisplayName] = useState(reloadMarker?.displayName ?? frameName?.name ?? automaticName);
  const [entranceSettings, setEntranceSettings] = useState<WebJoinSettings | null>(reloadMarker ? { displayName: reloadMarker.displayName, microphone: reloadMarker.microphone, camera: reloadMarker.camera } : null);
  const [callName, setCallName] = useState<string>();
  const autoArrivalAttempted = useRef(false);
  const resumeAttempted = useRef(false);
  const nameEdited = useRef(frameName !== undefined);
  const [callSurface, setCallSurface] = useState<typeof CallSurface | null>(null);
  const session = entrance.phase === "admitted" ? entrance.joined.session : undefined;
  const subscribeReportAccess = useCallback((listener: () => void) => session?.subscribe(listener) ?? (() => undefined), [session]);
  const reportAccessExpiry = useCallback(() => session?.mediaExpiresAt(), [session]);
  const liveReportExpiresAt = useSyncExternalStore(subscribeReportAccess, reportAccessExpiry, reportAccessExpiry);
  const ended = entrance.phase === "ended" ? entrance.call : undefined;
  const reportExpired = useReportCredentialExpired(ended?.reportExpiresAt ?? liveReportExpiresAt);
  const reportsAvailable = useProblemReports(publicAPIBaseURL(), session?.reloadMarker().tenantId ?? ended?.tenantId);
  // The app draws over the entrance frame in this same paint. What the visitor typed there, and where the cursor is, carry on in the real field.
  useLayoutEffect(() => {
    const typed = readFrameName();
    removeEntranceFrame();
    if (!typed) return;
    nameEdited.current = true;
    setDisplayName(typed.name);
    const field = typed.focused ? nameFieldIn(document) : null;
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(...typed.selection);
  }, []);
  const active = useRef(true);
  const arrivals = useRef<AbortController>(undefined);
  const keptAdmission = useRef<JoinedSpace>(undefined);
  const audioOutputUnlock = useRef<AudioOutputUnlock | null>(null);
  const releaseAudioOutputUnlock = useCallback(() => {
    audioOutputUnlock.current?.release();
    audioOutputUnlock.current = null;
  }, []);
  const defaultJoinOptions = useMemo<WebJoinSettings>(() => ({ ...(entranceSettings ?? devicesOff), displayName }), [displayName, entranceSettings]);
  useEffect(() => {
    if (entrance.phase === "idle" || entrance.phase === "failed" || entrance.phase === "ended") releaseAudioOutputUnlock();
  }, [entrance.phase, releaseAudioOutputUnlock]);
  useEffect(() => releaseAudioOutputUnlock, [releaseAudioOutputUnlock]);
  useEffect(() => {
    active.current = true;
    const arriving = (arrivals.current = new AbortController()); // A visitor who leaves stops any arrival still waiting for room.
    return () => {
      active.current = false;
      arriving.abort();
      const left = latest.current;
      // Once the call UI is ready, its own unmount releases the arrival.
      if (left.phase === "waiting") void leaveArrival(client, left.waiting.arrival).catch(() => undefined);
      if (left.phase === "admitted" && left.callUi === "loading") void left.joined.session.leave().catch(() => undefined);
      void (left.phase === "ended" ? left.call.release() : keptAdmission.current?.session.leave())?.catch(() => undefined);
    };
  }, [client, latest]);
  /** Applies the outcome of arrival `attempt`. An admission the entrance no longer wants (a later arrival replaced it, or the page closed) is given back. */
  const settle = useCallback(
    (attempt: number, outcome: ArrivalOutcome) => {
      if (send({ ...outcome, attempt }) && active.current) return;
      releaseAdmission(outcome);
    },
    [send],
  );
  useEffect(() => {
    if (!reloadMarker) warmCall();
  }, [reloadMarker]);
  // Sync closes the socket of a call that ended, so the next call's socket is warmed while the visitor reads the leave screen.
  const warmAfterCall = ended?.phase === "left" || ended?.phase === "failed";
  useEffect(() => {
    if (warmAfterCall) warmCall();
  }, [warmAfterCall]);
  const resumeReload = useCallback((attempt: number) => resumeReloadAdmission({ storage: () => globalThis.sessionStorage, client, marker: reloadMarker, expectedSlug: slug, attempted: resumeAttempted, attempt, settle }), [client, reloadMarker, settle, slug]);
  useEffect(() => {
    if (resumeAutomatically) void onceOnline(arrivals.current?.signal).then(() => void (resumeReload(latest.current.attempt) || resumeAttempted.current || send({ type: "failed", attempt: latest.current.attempt, failure: resumeFailure(undefined) }))); // A marker can run out during the wait.
  }, [latest, resumeAutomatically, resumeReload, send]);
  const start = useCallback(
    (settings: WebJoinSettings = defaultJoinOptions, fromStep = false) => {
      const normalizedDisplayName = settings.displayName.trim();
      const inviteToken = inviteCode ?? readSpaceInviteToken(globalThis.location?.hash ?? "");
      if (!normalizedDisplayName || !canStart(latest.current)) return;
      audioOutputUnlock.current ??= unlockAudioOutput();
      const previous = latest.current;
      setDisplayName(normalizedDisplayName);
      setEntranceSettings({ ...settings, displayName: normalizedDisplayName });
      try {
        globalThis.localStorage.setItem(displayNameStorageKey, normalizedDisplayName);
      } catch {
        /* Joining works with storage disabled. */
      }
      if ((slug || inviteCode) && !inviteToken) {
        send({ type: "failed", attempt: previous.attempt, failure: { message: neutralSpaceError, retryable: false } });
        return;
      }
      send({ type: "started", fromStep });
      setWaitingForRoom(false);
      let { attempt } = latest.current;
      void (async () => {
        await onceOnline(arrivals.current?.signal); // A chunk asked for while offline stays broken on this page.
        warmCall();
        warmLimbo();
        void loadCallSurface().catch(() => undefined);
        const release = pendingRelease(previous);
        if (release) {
          if (!keptAdmission.current) await release();
          if (!active.current || !send({ type: "rejoinReleased", attempt })) return;
          attempt = latest.current.attempt;
        }
        if (resumeReload(attempt) || (await returnToAdmission(keptAdmission, (outcome) => settle(attempt, outcome)))) return;
        const options = { displayName: normalizedDisplayName, slug, inviteToken, onCapacityWait: () => active.current && setWaitingForRoom(true), signal: arrivals.current?.signal };
        const arrived = await arriveForEntrance(client, options, navigatePublicSpace, () => active.current && latest.current.attempt === attempt);
        if (!arrived) return;
        setCallName(arrived.spaceName);
        settle(attempt, await arrivalEvent(client, arrived.arrival, arrived, (arrivalHandle) => reArrive(client, arrivalHandle, normalizedDisplayName, inviteToken)));
      })().catch((cause: unknown) => {
        if (browserSaysOnline()) reloadAfterChunkLoadFailure(cause); // This page can never load that chunk.
        if (active.current) send({ type: "failed", attempt, failure: entryFailure(cause) });
      });
    },
    [client, defaultJoinOptions, inviteCode, latest, navigatePublicSpace, resumeReload, send, settle, slug],
  );
  // The start page has asked already: a signed-in person never gets this far on it.
  const mayBeSignedIn = Boolean(slug || inviteCode);
  useEffect(() => {
    if (automaticName || reloadMarker || !mayBeSignedIn) return;
    let cancelled = false;
    void getAccount()
      .then((account) => {
        if (!cancelled && !nameEdited.current && account.callName.trim()) {
          setDisplayName((current) => current || account.callName);
          setAutomaticName(account.callName);
        }
      })
      .catch(() => undefined); // Anonymous visitors supply their own name.
    return () => {
      cancelled = true;
    };
  }, [automaticName, mayBeSignedIn, reloadMarker]);
  useEffect(() => {
    if (!rememberedAutoArrival || !rememberedDevices || autoArrivalAttempted.current) return;
    autoArrivalAttempted.current = true;
    void listedRememberedDevices(rememberedDevices).then((devices) => start({ ...devicesOff, ...devices, displayName: automaticName }));
  }, [automaticName, rememberedAutoArrival, rememberedDevices, start]);
  const waiting = entrance.phase === "waiting" && !entrance.cancelling ? entrance.waiting : undefined;
  const waitingAttempt = entrance.attempt;
  useEffect(() => {
    const arrival = waiting?.arrival;
    const arrivalHandle = arrival?.arrival_handle;
    if (!waiting || !arrival || !arrivalHandle) return;
    let cancelled = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const poll = async () => {
      try {
        await onceOnline();
        if (cancelled) return;
        const answer = await client.status({ arrivalHandle });
        if (cancelled) return;
        if (entranceStep(answer).state === "pending") {
          timer = globalThis.setTimeout(poll, arrivalRetryDelayMs(answer.retry_after));
          return;
        }
        // Building the outcome can make another request, and a Cancel and a new Join may have happened meanwhile: the stamp then marks this answer as stale and settle gives it back.
        settle(waitingAttempt, await arrivalEvent(client, answer, { inviteLink: waiting.inviteLink ?? "", spaceName: waiting.spaceName }, (handle) => reArrive(client, handle, displayName, inviteCode ?? readSpaceInviteToken(globalThis.location?.hash ?? ""))));
      } catch (cause) {
        if (cancelled) return;
        const failure = entryFailure(cause);
        // The request to join still stands without a network, so ask about it again.
        if (failure.unreachable && !browserSaysOnline()) timer = globalThis.setTimeout(poll, arrivalRetryDelayMs(undefined));
        else settle(waitingAttempt, { type: "failed", failure });
      }
    };
    timer = globalThis.setTimeout(poll, arrivalRetryDelayMs(arrival.retry_after));
    return () => {
      cancelled = true;
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, [client, displayName, inviteCode, settle, waiting, waitingAttempt]);
  const cancel = useCallback(async () => {
    const left = latest.current;
    if (left.phase !== "waiting" || !send({ type: "cancelRequested" })) return;
    try {
      await leaveArrival(client, left.waiting.arrival);
    } catch (cause) {
      if (!isTerminalArrivalError(cause)) {
        if (active.current) send({ type: "failed", attempt: left.attempt, failure: entryFailure(cause) });
        return;
      }
    }
    if (active.current) send({ type: "cancelled", attempt: left.attempt });
  }, [client, latest, send]);
  useEffect(() => {
    if (entrance.phase !== "admitted" || entrance.callUi === "ready") return;
    const { joined, attempt } = entrance;
    let cancelled = false;
    void loadCallSurface().then(
      (surface) => {
        if (cancelled || !active.current) return;
        setCallSurface(surface);
        send({ type: "callUiReady", attempt });
      },
      (cause: unknown) => {
        if (cancelled || !active.current) return;
        const release = () => joined.session.leave();
        send({ type: "callUiFailed", attempt, failure: entryFailure(cause), release });
        void release().then(
          () => reloadAfterChunkLoadFailure(cause),
          () => undefined,
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [entrance, send]);
  const onEnded = useCallback(
    (call: EndedCall) => {
      const admitted = latest.current;
      if (!send({ type: "callEnded", call })) return void call.release().catch(() => undefined);
      if (admitted.phase === "admitted" && !browserSaysOnline() && stoppedByNetwork(latest.current)) return void (keptAdmission.current = admitted.joined);
      call.release().catch(() => send({ type: "failed", attempt: admitted.attempt, failure: { message: "Couldn’t leave the call. Try Home again.", retryable: true } }));
    },
    [latest, send],
  );
  const settings = entranceSettings ?? defaultJoinOptions;
  const offline = useNetworkHold(entrance, latest, start);
  const renderSurface = () => {
    if (entrance.phase === "ended" && callSurface && !offline) {
      const { call, rejoining, failure, attempt } = entrance;
      const { HomeCountdown, StatusSurface, statusFailure } = callSurface;
      const goHome = () => {
        void call
          .release()
          .then(() => globalThis.location.assign("/"))
          .catch(() => send({ type: "failed", attempt, failure: { message: "Couldn’t leave the call. Try again.", retryable: true } }));
      };
      return (
        <main className="relative h-full">
          <StatusSurface
            phase={call.phase}
            episodeEndReason={call.endReason}
            endAction={call.offerSignUp ? { label: "Sign up free", onClick: () => globalThis.location.assign("/dashboard/sign-in") } : undefined}
            callName={call.callName}
            {...statusFailure(call.failure)}
            theme={{ colorScheme: mode }}
            onReportProblem={reportsAvailable && call.reportProblem && !reportExpired ? () => setReportOpen(true) : undefined}
            rejoinDisabled={rejoining}
            onRejoin={() => start(settings)}
            onHome={goHome}
          />
          {/* A call that ended for everyone has nothing to come back to, so the page goes home by itself. */}
          {call.phase === "episode-ended" && !failure && !rejoining && !reportOpen ? <HomeCountdown onHome={goHome} /> : null}
          {failure ? (
            <p role="alert" className="absolute inset-x-6 bottom-6 text-center text-sm">
              {failure.message}
            </p>
          ) : null}
        </main>
      );
    }
    if (entrance.phase === "admitted" && entrance.callUi === "ready" && callSurface) {
      const { LocalSpace } = callSurface;
      return (
        <LocalSpace
          admission={entrance.joined}
          reportsAvailable={reportsAvailable}
          reportUnavailableReason={reportExpired ? reportCredentialExpiredReason : undefined}
          onOpenReportProblem={(send, diagnostics) => {
            setReportDialog({ send, diagnostics });
            setReportOpen(true);
          }}
          displayName={settings.displayName}
          defaults={settings}
          spaceName={entrance.joined.spaceName}
          inviteLink={entrance.joined.inviteLink}
          onEnded={onEnded}
          audioOutputUnlock={audioOutputUnlock.current}
        />
      );
    }
    return (
      <main data-chalk data-chalk-theme={mode} className="flex h-full min-h-0 w-full flex-col overflow-hidden">
        <OfflineHold offline={offline} loaded={"stepOpen" in entrance && entrance.stepOpen}>
          <Suspense fallback={null}>{renderEntrance(entrance)}</Suspense>
        </OfflineHold>
      </main>
    );
  };
  const renderEntrance = (current: Entrance) => {
    switch (current.phase) {
      case "waiting":
        return (
          <LazyCallLimbo
            theme={{ colorScheme: mode }}
            spaceName={current.waiting.spaceName}
            message={current.failure?.message ?? `Asking to join ${current.waiting.spaceName ?? "the call"}`}
            detail={current.failure ? undefined : "The host will let you in."}
            joiningAs={current.failure ? undefined : displayName.trim()}
            participants={lobbyParticipants}
            action={{ label: "Cancel", onClick: () => void cancel(), disabled: current.cancelling }}
          />
        );
      case "failed":
        return <LazyFailedEntry failure={current.failure} spaceName={callName} colorScheme={mode} restarting={current.restarting} onAskAgain={() => start()} />;
      case "idle":
      case "arriving":
      case "admitted":
        return current.stepOpen && !(waitingForRoom && current.phase === "arriving") ? (
          <PreJoinStep
            spaceName={callName}
            displayName={displayName}
            onDisplayNameChange={(name) => {
              nameEdited.current = true;
              setDisplayName(name);
              warmCall();
            }}
            joining={current.phase !== "idle"}
            initialDevices={reloadMarker ? { microphone: reloadMarker.microphone, camera: reloadMarker.camera } : undefined}
            participants={lobbyParticipants}
            accessCardClosed={frameName !== undefined}
            onJoin={(devices: PreJoinJoinOptions) => start({ ...devices, displayName }, true)}
          />
        ) : (
          <LazyCallLimbo theme={{ colorScheme: mode }} spaceName={callName} {...arrivingCopy(callName, waitingForRoom && current.phase === "arriving")} />
        );
      case "ended":
        return <LazyCallLimbo theme={{ colorScheme: mode }} spaceName={callName} message={`Joining ${callName ?? "the call"}…`} />;
    }
  };
  const sendReport = ended?.reportProblem ?? reportDialog?.send;
  return (
    <div ref={reportFocusScope} className="contents">
      {renderSurface()}
      {sendReport && callSurface ? (
        <callSurface.ReportProblemDialog
          unavailableReason={reportExpired ? reportCredentialExpiredReason : !reportsAvailable ? "Reporting is temporarily unavailable. Your draft is kept here." : undefined}
          diagnostics={ended ? callSurface.reportDiagnostics(ended.callName ?? "Call", { status: ended.phase, lastError: ended.failure }) : (reportDialog?.diagnostics ?? "")}
          focusScope={reportFocusScope}
          open={reportOpen}
          onClose={() => setReportOpen(false)}
          onReportProblem={sendReport}
          colorScheme={mode}
        />
      ) : null}
    </div>
  );
}

/** Gives back an admission the entrance no longer wants. Any other outcome holds nothing to give back. */
function releaseAdmission(outcome: ArrivalOutcome): void {
  if (outcome.type === "admitted") void outcome.joined.session.leave().catch(() => undefined);
}

async function replacePublicSpaceHistory(_canonicalSlug: string, inviteLink: string): Promise<void> {
  globalThis.history?.replaceState(globalThis.history.state, "", inviteLink);
}
