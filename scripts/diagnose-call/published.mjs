/**
 * What a Participant had on, by the node's rows: when each source was published, muted and closed, and when their connection was down. A
 * person with everything off owes nobody anything, so the rules for silence and for missed media ask here first.
 */
import { attr, flag } from "./rows.mjs";

const PUBLICATION_EVENTS = new Set(["sfu.publication.started", "sfu.publication.stopped", "sfu.publication.held"]);

export const overlap = (a, b) => Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from));

/** The spans in which a state that `turnsOn` and `turnsOff` rows switch was on. The rows are in time order. */
export function spansOf(rows, { turnsOn, turnsOff, timeOf = (row) => row.time }) {
  const spans = [];
  let from;
  for (const row of rows) {
    if (turnsOn(row)) from ??= timeOf(row);
    else if (from !== undefined && turnsOff(row)) {
      spans.push({ from, to: timeOf(row) });
      from = undefined;
    }
  }
  return from === undefined ? spans : [...spans, { from, to: Infinity }];
}

export const during = (spans, span) => spans.some((on) => on.from <= span.to && on.to > span.from);

/**
 * Whether the publisher held (muted) or closed a track at any time in the span. A track that ends with its whole session
 * (`session_closed`) was open until then: the publisher may have dropped, so its last moments are not a choice.
 */
export function quietDuring(call, track, span) {
  const stopped = (row) => row.event === "sfu.publication.stopped" && (attr(row, "reason") !== "session_closed" || row.time <= span.from);
  const rows = call.nodeEvents(track.connection).filter((row) => PUBLICATION_EVENTS.has(row.event) && attr(row, "source") === track.source && attr(row, "media_kind") === track.kind);
  return during(spansOf(rows, { turnsOn: (row) => stopped(row) || (row.event === "sfu.publication.held" && flag(row, "held") === true), turnsOff: (row) => row.event !== "sfu.publication.stopped" }), span);
}

/** What a person asks their client for to turn a source off. The node never hears of it when their connection is down at that moment. */
const TURNS_OFF = new Set(["mute", "unpublish"]);

/**
 * The spans in which a Participant had a source on: published, and neither muted nor closed. One that ended with its session was still on
 * unless its person turned it off, so a source that a new connection never published again counts too.
 */
export function openSpans(call, participant, source) {
  const asked = (row) => row.event === "sdk.telemetry" && attr(row, "type") === "media_intent" && TURNS_OFF.has(attr(row, "action"));
  const rows = call.rowsOf(participant).filter((row) => (PUBLICATION_EVENTS.has(row.event) || asked(row)) && attr(row, "source") === source);
  return spansOf(
    rows.sort((a, b) => call.happenedAt(a) - call.happenedAt(b)),
    {
      turnsOn: (row) => row.event === "sfu.publication.started" || (row.event === "sfu.publication.held" && flag(row, "held") !== true),
      turnsOff: (row) => asked(row) || (row.event === "sfu.publication.stopped" ? attr(row, "reason") !== "session_closed" : flag(row, "held") === true),
      timeOf: call.happenedAt,
    },
  );
}

/** The spans in which the node had a Participant's connection down. */
export const downSpans = (call, participant) =>
  spansOf(
    call.rows.filter((row) => row.participant === participant && row.event === "sfu.peer.state"),
    { turnsOn: (row) => ["disconnected", "failed"].includes(attr(row, "state")), turnsOff: (row) => attr(row, "state") === "connected" },
  );

/** A client stops sending when the person mutes, and the node hears of it a moment later. */
const HOLD_LAG_MS = 2000;

/**
 * True when the node held (muted) every publication the Participant still had when `run` began, and released none of them before
 * the run's last stats window began: that window can still be silent from before the release. Such a Participant owes no media, so
 * its silence, and its viewers' silence, is what the person chose.
 */
export function heldThrough(call, participant, run) {
  const at = run.from + HOLD_LAG_MS;
  const until = run.samples.at(-1)?.start ?? run.to;
  const latest = new Map();
  for (const row of call.rows) {
    if (row.participant !== participant || row.time > at || !PUBLICATION_EVENTS.has(row.event)) continue;
    const key = `${attr(row, "source")}/${attr(row, "media_kind")}`;
    if ((latest.get(key)?.time ?? -Infinity) <= row.time) latest.set(key, row);
  }
  const live = [...latest.values()].filter((row) => row.event !== "sfu.publication.stopped");
  if (live.length === 0 || !live.every((row) => row.event === "sfu.publication.held" && flag(row, "held"))) return false;
  // Unholding a publication or starting a new one, such as a screen share, ends the exemption.
  const resumed = (row) => row.event === "sfu.publication.started" || (row.event === "sfu.publication.held" && flag(row, "held") === false);
  return !call.rows.some((row) => row.participant === participant && row.time > at && row.time < until && resumed(row));
}
