import { V1SyncError } from "../sync";
import type { ScreenShareOptions } from "./types";

export const OFF_RETRY_INITIAL_MS = 1000;
export type MediaIntent = { readonly enabled: boolean; readonly revision: number; readonly controlRevision: number; readonly options?: ScreenShareOptions; readonly previousEnabled: boolean };
type SourceResult = { readonly revision: number; readonly status: "confirmed" } | { readonly revision: number; readonly status: "failed"; readonly cause: unknown; cleanup: boolean };
type OffDebt = "none" | "owed" | "sent";
export type SourceWorker = {
  desired: MediaIntent;
  result: SourceResult;
  /** The intent the join captures for. A later one belongs to the person, and gets its own capture. */
  initialRevision: number;
  localEnabled: boolean;
  pause: Promise<void> | null;
  /** See "The owed off" below. */
  offDebt: OffDebt;
  offRetry: { timer: unknown; delayMs: number; running: boolean };
  serverSequence: number;
  forcedRevision: number | null;
  pausedPublicationId: string | null;
  capturePause: "none" | "pending" | "announced";
  awaitingLive: number | null;
  /** A source the join published whose on Sync has not accepted yet. See `#announceInitialOn`. */
  initialOn: { readonly revision: number; running: boolean; timer: unknown; delayMs: number } | null;
};
/*
 * The owed off. Turning media off is the device's decision and never fails, so an off the user asked for is a debt
 * (`offDebt`) on the source until Sync is known to have it. Two rules hold it together:
 *  1. A user off makes the debt "owed". It leaves "owed" only when Sync accepts an off ("sent"), Sync shows the source off
 *     (or on with a publication this device never paused), Sync accepts a newer on ("none"), or the client is disposed.
 *     A failed or rejected on, a reset after a failed Sync connection and a reconnect leave it untouched. A "sent" off
 *     that a later snapshot still shows on with our paused publication becomes "owed" again.
 *  2. Every resend of the debt after the user's own first attempt (reconnect replay, timer retry, snapshot retry) goes
 *     through `#resendOwedOff`, which holds the ownership check, the "Sync already off" skip, and the one-in-flight rule.
 */
function locallyOff(state: SourceWorker): boolean {
  return !state.desired.enabled || !state.localEnabled;
}
export function owesRemoteOff(state: SourceWorker): boolean {
  return state.offDebt === "owed" && locallyOff(state);
}
export function sourceWorker(enabled: boolean): SourceWorker {
  return {
    desired: { enabled, revision: 0, controlRevision: -1, previousEnabled: enabled },
    result: { revision: 0, status: "confirmed" },
    initialRevision: 0,
    localEnabled: enabled,
    pause: null,
    offDebt: "none",
    offRetry: { timer: null, delayMs: OFF_RETRY_INITIAL_MS, running: false },
    serverSequence: -1,
    forcedRevision: null,
    pausedPublicationId: null,
    capturePause: "none",
    awaitingLive: null,
    initialOn: null,
  };
}
/** Joining/offline actions never hold a worker while waiting on the lifecycle queue. */
export function rejectOffline(state: SourceWorker, intent: MediaIntent): void {
  if (intent.enabled) state.result = { revision: intent.revision, status: "failed", cause: new V1SyncError("Media enable requires a live call", "not_live"), cleanup: !intent.previousEnabled };
}
