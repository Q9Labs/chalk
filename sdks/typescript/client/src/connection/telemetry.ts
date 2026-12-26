import { Cause, Exit, Option } from "effect";
import type { ParsedAccessGrant } from "../access/grant";
import type { V1ControlState } from "../sync/v1-types";
import type { TelemetryOutbox } from "../telemetry/outbox";
import type { TelemetryCredential, TelemetryEvent } from "../telemetry/types";
import type { ConnectionJoinTraceEvent } from "./diagnostics";
import type { ConnectionLifecycleFailure } from "./lifecycle-failure";
import type { ConnectionState, LeaveFacts, LeaveInitiator, PageState } from "./types";

type EndReason = NonNullable<TelemetryEvent["end_reason"]>;

/** The facts the lifecycle holds about how a call ended. */
type EndFacts = { readonly removedByHost: boolean; readonly episodeEndConfirmed: boolean; readonly episodeEndReason: V1ControlState["endReason"]; readonly timedOut: boolean };

/** Why a connection reached `left` or `failed`, from the state it left. Page closing is told by the platform, not here. */
export function callEndReason(from: ConnectionState, to: "left" | "failed", facts: EndFacts): EndReason {
  if (to === "failed") return from === "joining" ? "join_failed" : "connection_lost";
  if (facts.removedByHost) return "removed";
  if (facts.episodeEndConfirmed) return facts.episodeEndReason === "maximum_duration" ? "time_limit" : "episode_ended";
  return facts.timedOut ? "connection_lost" : "left";
}

/** The credential telemetry leaves under, as the outbox reads it at send time: the grant's telemetry credential, which outlives the call, and the media credential for a server that sends none. */
export function telemetryCredential(grant: ParsedAccessGrant | null): TelemetryCredential | null {
  if (!grant) return null;
  const { token, expiresAt } = grant.telemetry ?? grant.media;
  return { tenantId: grant.subject.tenantId, subject: `${grant.subject.tenantId}/${grant.subject.episodeId}/${grant.subject.participantId}`, token, expiresAt: Date.parse(expiresAt) };
}

/** Times one outage, from the first recovery request to the recovery that ends it. */
export function createOutageClock(now: () => number) {
  let startedAt: number | null = null;
  return {
    begin: () => {
      startedAt ??= now();
    },
    /** Milliseconds since `begin`, or undefined when no outage was open. */
    end: (): number | undefined => {
      const outage = startedAt === null ? undefined : now() - startedAt;
      startedAt = null;
      return outage;
    },
  };
}

/**
 * Why the client entered `leaving`: who started the Leave and what the page was doing then. The first Leave's cause stays until the
 * next join, so a second Leave while leaving does not overwrite who started it.
 */
export function makeLeaveCause(telemetry: { pageState(): PageState } | undefined) {
  let facts: LeaveFacts | null = null;
  return {
    note: (initiator: LeaveInitiator): void => void (facts ??= { leave_initiator: initiator, page_state: telemetry?.pageState() ?? "visible" }),
    /** The end of a call, with the Leave's cause when it ended in a Leave. */
    ended: <Reason extends string>(end_reason: Reason) => ({ end_reason, ...(end_reason === "left" ? facts : null) }),
    /** The cause on the `leaving` state change; a join forgets the last one. */
    of: (state: ConnectionState) => {
      if (state === "joining") facts = null;
      return state === "leaving" && facts ? { leave: facts } : null;
    },
  };
}

/**
 * The join attempt in flight. One that ends without the call going live records why, who and at which step
 * (client.join_abandoned) and sends it at once, so an attempt given up mid-join never reads as a socket closing with no caller.
 */
export function makeJoinAttempt(input: { readonly telemetry: TelemetryOutbox | undefined; readonly now: () => number; readonly trace: () => readonly ConnectionJoinTraceEvent[] }) {
  let attempt: { readonly startedAt: number; leftBy: LeaveInitiator | null } | null = null;
  return {
    begin: (): void => void (attempt = { startedAt: input.now(), leftBy: null }),
    /** The first Leave during the attempt names who gave it up. */
    leave: (initiator: LeaveInitiator): void => void (attempt && (attempt.leftBy ??= initiator)),
    end: (exit: Exit.Exit<void, ConnectionLifecycleFailure>): void => {
      const ended = attempt;
      attempt = null;
      const { telemetry } = input;
      if (!ended || !telemetry || Exit.isSuccess(exit)) return;
      telemetry.obs.fact("client.join_abandoned", { client_session_id: telemetry.clientSessionId, join_elapsed_ms: input.now() - ended.startedAt, ...abandonment(exit.cause, ended.leftBy, input.trace(), ended.startedAt) });
      void telemetry.flush();
    },
  };
}

/**
 * The step an attempt stopped at: the one that failed, else the newest still running, not the outer join span a failure ends after it.
 * The capture runs beside the other steps, so the last one to end is not where the attempt was waiting.
 */
function stoppedAt(steps: readonly ConnectionJoinTraceEvent[]): ConnectionJoinTraceEvent["step"] {
  const ended = new Set(steps.filter((span) => span.outcome !== "started").map((span) => span.spanId));
  const newestFirst = [...steps].reverse();
  const stopped = newestFirst.find((span) => span.outcome === "failed") ?? newestFirst.find((span) => !ended.has(span.spanId)) ?? newestFirst[0];
  return stopped?.step ?? "join";
}

/** Why, who and at which step a join attempt that never went live gave out. */
function abandonment(cause: Cause.Cause<ConnectionLifecycleFailure>, leftByLeave: LeaveInitiator | null, trace: readonly ConnectionJoinTraceEvent[], startedAt: number) {
  // Only a Leave or the client's own teardown interrupts a join, so an interrupt no Leave named is close().
  const leftBy = leftByLeave ?? (Cause.hasInterrupts(cause) ? "close" : null);
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
  return {
    abandon_reason: leftBy === "close" ? leftBy : leftBy ? "leave" : "failed",
    join_step: stoppedAt(trace.filter((span) => span.step !== "join" && span.timestamp >= startedAt)),
    ...(leftBy ? { leave_initiator: leftBy } : failure && { code: failure.code }),
  } as const;
}
