import type { ChalkWhiteboardSummary, ChalkWhiteboardV1Transport } from "@q9labsai/chalk-client";
import { useEffect, useState } from "react";
import { whiteboardEvents } from "../whiteboard/wire-adapters";

/** `subscribe` stays the same function while ready. The board listens again when it changes, and a new listener downloads the whole board. */
type ReadyScene = { readonly status: "ready"; readonly transport: ChalkWhiteboardV1Transport; readonly subscribe: ReturnType<typeof whiteboardEvents> };
type WhiteboardSceneSubscription = { readonly status: "closed" | "loading" } | ReadyScene | { readonly status: "failed"; readonly error: Error };

const errorMessage = (cause: unknown): Error => (cause instanceof Error ? cause : new Error("Whiteboard could not connect."));
const summaryError = (summary: ChalkWhiteboardSummary): Error => (summary.error ? new Error(summary.error.message) : errorMessage(undefined));
const isFinalRefusal = (cause: unknown): boolean => typeof cause === "object" && cause !== null && "recoverable" in cause && cause.recoverable === false;
const MAX_RECOVERY_ATTEMPTS = 3;
const recoveryDelayMs = (attempt: number): number => 250 * 2 ** attempt;

/** Subscribes while `seat` names a Participant that reached live; a new seat starts a new subscription. */
export function useWhiteboardSceneSubscription(transport: ChalkWhiteboardV1Transport | null, active: boolean, seat: string | null): WhiteboardSceneSubscription {
  const [subscription, setSubscription] = useState<WhiteboardSceneSubscription>({ status: "closed" });

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [resource] Own scene subscription startup and bounded recovery; cancel recovery, unsubscribe summaries and stop the scene on cleanup.
  useEffect(() => {
    if (!active || !transport || seat === null) {
      setSubscription({ status: "closed" });
      return;
    }

    let disposed = false;
    let starting = false;
    let startupSettled = false;
    let ready = false;
    let recoveryAttempts = 0;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let latestSummary: ChalkWhiteboardSummary | undefined;
    const observesSummary = transport.subscribeSummary !== undefined;

    // Every stroke reports "ready" again. The same answer keeps the same state, so a stroke doesn't render the whole call.
    const markReady = (): void => {
      recoveryAttempts = 0;
      ready = true;
      setSubscription((current) => (current.status === "ready" && current.transport === transport ? current : { status: "ready", transport, subscribe: whiteboardEvents(transport) }));
    };

    const clearRecoveryTimer = (): void => {
      if (recoveryTimer === undefined) return;
      globalThis.clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
    };

    const recover = (cause: unknown, recoverable = true): void => {
      if (disposed || recoveryTimer !== undefined || starting) return;
      // A refusal the transport marks final (the seat ended) is refused again on every restart.
      if (!recoverable || recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
        setSubscription({ status: "failed", error: errorMessage(cause) });
        return;
      }
      const attempt = recoveryAttempts++;
      setSubscription({ status: "loading" });
      recoveryTimer = globalThis.setTimeout(() => {
        recoveryTimer = undefined;
        start();
      }, recoveryDelayMs(attempt));
    };

    const handleSummary = (summary: ChalkWhiteboardSummary): void => {
      latestSummary = summary;
      if (disposed) return;
      if (summary.status === "unsubscribed") {
        setSubscription({ status: "loading" });
        return;
      }
      if (summary.status === "ready") {
        if (!starting || startupSettled) markReady();
        return;
      }
      if (summary.status === "loading" || summary.status === "recovering") {
        // Keep the canvas and its uncommitted local edits mounted during replay.
        if (!ready) setSubscription({ status: "loading" });
        return;
      }
      if (summary.status === "failed") {
        starting = false;
        setSubscription({ status: "loading" });
        recover(summaryError(summary), !isFinalRefusal(summary.error));
      }
    };

    const start = (): void => {
      if (disposed || starting) return;
      clearRecoveryTimer();
      starting = true;
      startupSettled = false;
      setSubscription({ status: "loading" });
      void Promise.resolve()
        .then(() => transport.startSceneSubscription())
        .then(
          () => {
            starting = false;
            startupSettled = true;
            if (disposed) return;
            if (!latestSummary || latestSummary.status === "ready") markReady();
          },
          (cause: unknown) => {
            starting = false;
            if (!disposed && observesSummary) recover(cause, !isFinalRefusal(cause));
            else if (!disposed) setSubscription({ status: "failed", error: errorMessage(cause) });
          },
        );
    };

    setSubscription({ status: "loading" });
    const unsubscribeSummary = transport.subscribeSummary?.(handleSummary);
    start();

    return () => {
      disposed = true;
      clearRecoveryTimer();
      unsubscribeSummary?.();
      void Promise.resolve(transport.stopSceneSubscription());
    };
  }, [active, transport, seat]);

  return subscription;
}
