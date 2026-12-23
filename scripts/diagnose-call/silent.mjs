/**
 * `publisher_silent` (broken): a Participant whose client sent nothing while something it had on should have sent.
 *
 * A client that sends nothing is no fault by itself. A person who muted the microphone and turned the camera off chose it, and in
 * production nearly every such stretch is one. So the node must say that a microphone or camera was on, neither muted nor closed, and
 * that less of it arrived than the keep-alives of a quiet microphone. A shared screen that does not change sends next to nothing, and its
 * viewers still see it, so a screen counts only when no picture of it ever arrived.
 */
import { runsOf, seconds } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { intake, KEEP_ALIVE_MS, TICK_MS } from "./owed.mjs";
import { openSpans, overlap } from "./published.mjs";
import { mediaOf } from "./quality.mjs";
import { attr, number } from "./rows.mjs";

const SCREENS = new Set(["screen", "screen_audio"]);

/**
 * Whether the node got as little of a source, in a span in which `published` had it on, as only a dead one sends. Without rows nothing says
 * that it got more. A screen shared again has its own media section and counters, so what an earlier share sent says nothing of this one.
 */
function dead(call, published, source, span) {
  const tracks = mediaOf(call).ingress.filter((track) => track.participant === published.participant && track.source === source);
  if (SCREENS.has(source)) {
    const own = tracks.filter((track) => track.connection === published.connection && track.rows[0].time >= published.time);
    return own.length > 0 && own.every((track) => number(track.rows.findLast((row) => row.time <= span.to) ?? track.rows[0], "packets") === 0);
  }
  return tracks.map((track) => intake(track, span)).every(({ packets, ms }) => ms === 0 || packets < ms / KEEP_ALIVE_MS / 2);
}

/**
 * The source a Participant had on for more than `silence_ms` of the run while the node got nothing of it, with the row that turned it on.
 * The node's rows and the client's windows do not line up, so one turned off as the run began or on as it ended counts for nothing: it has
 * to be on a row's length inside the run.
 */
function deadSource(call, run, thresholds) {
  const inside = { from: run.from + TICK_MS, to: run.to - TICK_MS };
  const opened = call.rowsOf(run.participant).filter((row) => row.event === "sfu.publication.started" && row.time < run.to);
  for (const source of new Set(opened.map((row) => attr(row, "source")))) {
    const spans = openSpans(call, run.participant, source).map((on) => ({ ...on, from: Math.max(on.from, run.from), to: Math.min(on.to, run.to) }));
    for (const on of spans) {
      const published = opened.findLast((row) => attr(row, "source") === source && row.time <= on.to);
      if (published && overlap(on, inside) > thresholds.silence_ms && dead(call, published, source, on)) return { source, row: published };
    }
  }
  return undefined;
}

/** Why a silent client is a fault, or undefined when it had nothing on. */
function silentCause(call, run, thresholds) {
  const events = call.nodeEvents(run.connection);
  if (events.length === 0) return { why: cause("the client's sender sent 0 kbps; the SFU node logged no event for this connection, so the node's part is not proved", "publishing", "client"), rows: [] };
  if (!call.rowsOf(run.participant).some((row) => row.event === "sfu.publication.started")) return { why: cause("the node logged no publication for this connection, and the client's sender sent 0 kbps", "publishing", "client"), rows: [] };
  const found = deadSource(call, run, thresholds);
  return found && { why: cause(`the ${String(found.source).replace("_", " ")} was on, neither muted nor closed, and nothing of it reached the node`, "publishing", "client"), rows: [found.row] };
}

/** @param {any} call @param {{ silence_ms: number }} thresholds */
export function publisherSilent(call, thresholds) {
  return runsOf(call.samples, (row) => number(row, "send_bitrate_kbps") === 0).flatMap((run) => {
    const someoneElse = call.samples.some((sample) => sample.participant !== run.participant && sample.end > run.from && sample.start < run.to);
    const found = run.to - run.from > thresholds.silence_ms && someoneElse ? silentCause(call, run, thresholds) : undefined;
    if (!found) return [];
    return [finding("publisher_silent", run.participant, run.from, run.to, `sent no media for ${seconds(run.to - run.from)} s while another Participant was in the call`, found.why, [...run.samples.map((sample) => sample.row), ...found.rows])];
  });
}
