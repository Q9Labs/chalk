// @ts-check
/**
 * Audio that reached a viewer and was not heard, from two witnesses: each call_stats sample's `tracks` (what every received track got in
 * the window: packets, and for audio the decoded `audio_energy` and the element's `playout`), and the client's own `audio_receive_stuck`
 * report. `recv_bitrate_kbps` sums audio and video, so a viewer whose video flows reads as receiving even when every audio track is silent.
 *
 * - `autoplay_blocked`: the browser refused play() (NotAllowedError) and plays nothing until the person clicks the page. One finding from
 *   the first blocked window or report until a track plays, because both witnesses, and each blocked track, tell of the same silence. It is
 *   broken for a person who took part and still heard nothing. It is a note for a page nobody has touched since it opened: its person never
 *   published, wrote or played a sound, so the browser is waiting for a click and the call did not fail.
 * - `audio_stuck` (broken): the client reported a track it could not hear for another reason, named by how far the receive got.
 * - `audio_silent` (broken), in two shapes, each held for a run of samples:
 *   - the audio element was not playing (`paused` or `no_element`) while audio packets arrived, for `silence_ms` or longer, and no
 *     refused play() explains it: the bytes reached the browser and were never played;
 *   - every audio track decoded to zero energy while its packets arrived and video flowed, for AUDIO_SILENT_MS or longer. A person who
 *     is unmuted but not speaking also decodes near zero, so only a long run with video flowing counts, and the finding says the
 *     publisher's input may be the silent end.
 */
import { runsOf, seconds } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { stuckReports } from "./reports.mjs";
import { attr, number } from "./rows.mjs";

/** A run of zero-energy audio this long, with video flowing, is not a pause in the conversation. */
const AUDIO_SILENT_MS = 120_000;
const NOT_PLAYING = new Set(["paused", "no_element"]);

/** How far a received audio track got before it stopped, and which side owns the next step. @type {Record<string, [string, string]>} */
const RECEIVE_STOPS = {
  announced: ["the track was announced but the client never asked for it", "client"],
  pull_requested: ["the client asked for the track and got no answer", "SFU"],
  pull_failed: ["the client's request for the track failed", "SFU"],
  pull_succeeded: ["the track was pulled but never arrived", "SFU"],
  track_received: ["the track arrived but no bytes flowed", "SFU"],
  bytes_flowing: ["bytes flowed but the audio element did not play", "client"],
  element_bound: ["the audio element was bound but did not play", "client"],
};

/** @typedef {{ mid?: string, kind?: string, packets?: number, lost?: number, audio_energy?: number, playout?: string }} Track */
/** @typedef {{ participant: string, at: number, row: any, event: Record<string, any> }} StuckReport */
/** @typedef {{ participant: string, from: number, to: number, windows: any[], reports: StuckReport[] }} Blocked one stretch in which nothing the browser received was played */

/** The tracks a call_stats row names; an export can hand them over as JSON text. @param {any} row @returns {Track[]} */
export function tracksOf(row) {
  const tracks = attr(row, "tracks");
  if (Array.isArray(tracks)) return tracks;
  if (typeof tracks !== "string") return [];
  try {
    const parsed = JSON.parse(tracks);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const flowing = (/** @type {Track} */ track) => Number(track.packets ?? 0) > 0;
const audio = (/** @type {any} */ row) => tracksOf(row).filter((track) => track.kind === "audio" && flowing(track));

/** The audio element did not play while audio packets arrived. @param {any} row */
const unplayed = (row) => {
  const tracks = audio(row);
  return tracks.length > 0 && tracks.every((track) => NOT_PLAYING.has(String(track.playout)));
};

/** Audio packets arrived at elements that were paused, which is how a refused play() leaves them. @param {any} row */
const paused = (row) => unplayed(row) && audio(row).every((track) => track.playout === "paused");

/** Some audio played, so the browser lets this page make sound. @param {any} row */
const heard = (row) => tracksOf(row).some((track) => track.kind === "audio" && track.playout === "playing");

/** Every arriving audio track decoded to zero energy while video flowed. An element that is not playing decodes nothing, which `unplayed` tells. @param {any} row */
const zeroEnergy = (row) => {
  const tracks = audio(row);
  return tracks.length > 0 && !unplayed(row) && tracks.every((track) => track.audio_energy === 0) && tracksOf(row).some((track) => track.kind === "video" && flowing(track));
};

const refused = (/** @type {StuckReport} */ report) => report.event.play_result === "NotAllowedError";

/**
 * Each stretch in which one person's browser refused to play: the refused reports and the unplayed windows with no played sound between
 * them. A stretch with no refused report is not the browser's autoplay block, and is left to `audio_silent`.
 * @param {any} call @param {StuckReport[]} reports @returns {Blocked[]}
 */
function blockedStretches(call, reports) {
  const marks = [...call.samples.filter((/** @type {any} */ sample) => paused(sample.row) || heard(sample.row)), ...reports.filter(refused)];
  return [...Map.groupBy(marks, (mark) => mark.participant).entries()].flatMap(([participant, own]) => {
    /** @type {Blocked[]} */
    const stretches = [];
    /** @type {Blocked | undefined} */
    let open;
    for (const mark of own.toSorted((a, b) => (a.start ?? a.at) - (b.start ?? b.at))) {
      if (mark.connection && heard(mark.row)) {
        open = undefined;
        continue;
      }
      const [from, to] = [mark.start ?? mark.at, mark.end ?? mark.at];
      if (!open) stretches.push((open = { participant, from, to, windows: [], reports: [] }));
      open.to = Math.max(open.to, to);
      (mark.connection ? open.windows : open.reports).push(mark);
    }
    return stretches.filter((stretch) => stretch.reports.length > 0);
  });
}

/** What only a person at the page does: publish, write, or press a control. A client subscribes by itself. @param {any} row */
const acted = (row) => row.event === "sfu.publication.started" || number(row, "send_bitrate_kbps") > 0 || attr(row, "type") === "chat_send" || (attr(row, "type") === "media_intent" && attr(row, "action") !== "subscribe");

/** Whether the person had taken part, or had heard a sound, by the time the stretch ended. @param {any} call @param {Blocked} stretch */
const tookPart = (call, stretch) => call.rowsOf(stretch.participant).some((/** @type {any} */ row) => call.happenedAt(row) <= stretch.to && (acted(row) || heard(row)));

/** @param {StuckReport} report */
const unheard = ({ event }) => `could not hear the ${event.source.replace("_", " ")} for ${seconds(event.duration_ms ?? 0)} s`;

/** @param {any} call @param {Blocked} stretch */
function blockedFinding(call, stretch) {
  const [first] = stretch.reports;
  const silent = stretch.windows.reduce((total, sample) => total + sample.end - sample.start, 0);
  const experience = silent > 0 ? `heard nothing for ${seconds(silent)} s while audio packets kept arriving` : unheard(first);
  const waiting = !tookPart(call, stretch);
  const text = `the browser blocked playback until the viewer clicks the page (play() refused with NotAllowedError, receive state ${first.event.receive_state ?? "not logged"})${waiting ? "; the viewer had not published, written or played any sound, so nobody had clicked yet" : ""}`;
  return finding("autoplay_blocked", stretch.participant, stretch.from, stretch.to, experience, cause(text, "receiving", "client"), [...stretch.reports.map((report) => report.row), ...stretch.windows.map((sample) => sample.row)], waiting);
}

/** One finding per audio track the viewer could not hear, named by how far the receive got. @param {StuckReport} report */
function stuckFinding(report) {
  const { participant, at, row, event } = report;
  const [stop, side] = RECEIVE_STOPS[event.receive_state] ?? [`the furthest receive state was ${event.receive_state ?? "not logged"}`, "unknown"];
  const detail = [event.media_error_kind && event.media_error_kind !== "unknown" ? `error ${event.media_error_kind}` : undefined, event.media_error_step ? `at ${event.media_error_step}` : undefined].filter(Boolean).join(" ");
  return finding("audio_stuck", participant, at, at, unheard(report), cause(`${stop}${detail ? ` (${detail})` : ""}`, "receiving", side), [row]);
}

/** Whether a report tells of the same unplayed sound as a run of unplayed windows: bytes arrived and the element did not play. @param {any} run @param {StuckReport} report */
const sameSound = (run, report) => report.participant === run.participant && ["bytes_flowing", "element_bound"].includes(report.event.receive_state) && report.at >= run.from && report.at <= run.to;

/**
 * Every finding about sound a viewer did not hear.
 * @param {any} call
 * @param {{ silence_ms: number }} thresholds
 */
export function audioFindings(call, thresholds) {
  /** @type {StuckReport[]} */
  const reports = stuckReports(call);
  const blocked = blockedStretches(call, reports);
  const explained = new Set(blocked.flatMap((stretch) => stretch.windows.map((sample) => sample.row)));
  const held = (/** @type {(row: any) => boolean} */ match, /** @type {number} */ minimum) => runsOf(call.samples, match).filter((run) => run.to - run.from >= minimum);
  const silent = (/** @type {any} */ run, /** @type {string} */ text, /** @type {string} */ side, /** @type {any[]} */ told = []) =>
    finding("audio_silent", run.participant, run.from, run.to, `heard nothing for ${seconds(run.to - run.from)} s while audio packets kept arriving`, cause(text, "receiving", side), [...run.samples.map((/** @type {any} */ sample) => sample.row), ...told]);
  const other = reports.filter((report) => !refused(report));
  const mute = held((row) => unplayed(row) && !explained.has(row), thresholds.silence_ms);
  const told = (/** @type {any} */ run) => other.filter((report) => sameSound(run, report));
  return [
    ...blocked.map((stretch) => blockedFinding(call, stretch)),
    ...other.filter((report) => !mute.some((run) => sameSound(run, report))).map(stuckFinding),
    ...mute.map((run) =>
      silent(
        run,
        "the browser did not play the audio it received (the audio element was paused or missing)",
        "client",
        told(run).map((report) => report.row),
      ),
    ),
    ...held(zeroEnergy, AUDIO_SILENT_MS).map((run) => silent(run, "every audio track it received decoded to silence while its packets kept arriving and video flowed; the publisher's input may be the silent end", "unknown")),
  ];
}
