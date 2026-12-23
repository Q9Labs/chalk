/**
 * What a viewer missed of the media it was owed (owed.mjs), for how long and why, and whether a client's report that it could not hear a
 * track (`audio_receive_stuck`) names something it missed.
 *
 * The client reports a track that does not play 10 s after it was told of it. It cannot tell why: a publisher that lost its network
 * sends nothing to anybody, and after a reconnect the client can forget that it asked for a track and is playing it. So the node says
 * whether there was sound, and the client's own stats say whether it arrived and played.
 */
import { seconds, short } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { awayDuring, intake, KEEP_ALIVE_MS, missable, owedOf, owedTracks, subscriptionRows } from "./owed.mjs";
import { downSpans, during, overlap, quietDuring } from "./published.mjs";
import { mediaOf } from "./quality.mjs";
import { attr, number, tracksOf } from "./rows.mjs";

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
const UNPLAYED = new Set(["paused", "no_element"]);
/**
 * Whether a stats window shows a track's sound playing. A page that finds no audio element for a track calls its playout `unknown`, and then
 * only decoded sound shows it: in a week of production calls a paused element left the energy at zero in all but 12 of 44,687 windows.
 */
export const played = (one) => one.playout === "playing" || (!UNPLAYED.has(String(one.playout)) && Number(one.audio_energy ?? 0) > 0);
/** The node calls a connection disconnected this long after its last packet. */
const DISCONNECT_LAG_MS = 5000;
/** Fewer packets than this are too few to say that a track was flowing, or whether the viewer heard it. */
const FEW_PACKETS = 15;
/** A window in which this share of a track's sound played is one in which the viewer heard it. */
const HEARD_SHARE = 0.5;

export const nameOf = (track) => `${short(track.participant)}'s ${String(track.source).replace("_", " ")}`;

/**
 * How long another viewer decoded speech from a track during the run, the best of them, or undefined when no one else took it.
 * `audio_energy` is a thousand times the sound's mean square, summed over the window's seconds, so 1 a second is about -30 dBFS: quiet speech.
 * Only windows that lie inside the run count: the sound in one that reaches out of it may be sound that this viewer heard too.
 */
function heardElsewhere(call, run, track) {
  const heard = new Map();
  for (const sample of call.samples) {
    if (sample.participant === run.participant || sample.start < run.from || sample.end > run.to) continue;
    const mids = new Set(subscriptionRows(call, sample, track).map((row) => String(attr(row, "mid"))));
    const taken = tracksOf(sample.row).filter((one) => one.kind === "audio" && Number(one.packets ?? 0) > 0 && mids.has(String(one.mid)));
    if (taken.length === 0) continue;
    const spoken = taken.some((one) => Number(one.audio_energy ?? 0) >= (sample.end - sample.start) / 1000);
    heard.set(sample.participant, (heard.get(sample.participant) ?? 0) + (spoken ? sample.end - sample.start : 0));
  }
  return heard.size === 0 ? undefined : Math.max(...heard.values());
}

/**
 * The track that had sound in it while a viewer decoded only silence, and whether another viewer `heard` it, or undefined when the silence
 * was the publisher's. Another viewer who took the same track settles it. With no other listener, a microphone settles it by itself: it sends only keep-alives while it hears
 * nothing. A shared screen's sound does not, because it sends packets all the time, playing or not.
 */
export function soundIn(call, run, thresholds) {
  for (const track of missable(owedTracks(call, run), thresholds)) {
    if (track.kind !== "audio") continue;
    const elsewhere = heardElsewhere(call, run, track);
    const alone = elsewhere === undefined;
    if (alone ? track.source === "microphone" && track.contentMs >= track.ms / 2 : elsewhere > thresholds.silence_ms) return { track, heard: !alone };
  }
  return undefined;
}

/** Whether the node measured any sound of the others during the run. Without that nothing says whether there was any. */
export const soundMeasured = (call, run) => mediaOf(call).ingress.some((track) => track.kind === "audio" && track.participant !== run.participant && overlap({ from: track.rows[0].time, to: track.rows.at(-1).time }, run) > 0);

/** The most missed track in words: sound counts for the time there was some, a picture for the time it was sent. */
export const missedText = (track) => (track.kind === "audio" ? `${seconds(track.contentMs)} s of sound from ${nameOf(track)}` : `${seconds(track.contentMs)} s of ${nameOf(track)}`);

/**
 * The viewer's client asked the node for a track long after it could have, or not at all, as the cause of what it missed. The node logs
 * each subscription as it starts, so a track with none was never asked for. A page out of sight is said, because the client looks for
 * new tracks less there.
 */
export function unaskedCause(call, run, track, thresholds) {
  const published = call.nodeEvents(track.connection).findLast((row) => row.event === "sfu.publication.started" && attr(row, "source") === track.source && attr(row, "media_kind") === track.kind && row.time <= run.to);
  const joined = call.nodeEvents(run.connection)[0];
  if (!published || !joined) return undefined;
  const due = Math.max(published.time, joined.time);
  const asked = subscriptionRows(call, run, track).find((row) => ["sfu.subscription.started", "sfu.subscription.resumed"].includes(row.event) && row.time >= due);
  const until = Math.min(asked?.time ?? Infinity, run.to);
  if (overlap({ from: due, to: until }, run) <= thresholds.silence_ms) return undefined;
  const away = awayDuring(call, run, { from: due, to: until }) ? ", while its page was out of sight" : "";
  const late = asked ? `asked for ${nameOf(track)} only ${seconds(asked.time - due)} s after it could have` : `had not asked for ${nameOf(track)}, which the node was receiving`;
  return { why: cause(`the viewer's client ${late}${away}`, "receiving", "client"), rows: [published, ...(asked ? [asked] : [])] };
}

/** The viewer's own connection was down for part of what it missed, by the node. */
export function viewerDownCause(call, run) {
  const down = call.nodeEvents(run.connection).find((row) => row.event === "sfu.peer.state" && ["disconnected", "failed"].includes(attr(row, "state")) && row.time >= run.from - DISCONNECT_LAG_MS && row.time <= run.to);
  return down && { why: cause(`the viewer's own connection was down: the node had it ${attr(down, "state")}`, "reconnecting", "client"), rows: [down] };
}

/**
 * What a stats window of the viewer says of a track, with the `share` of its sound that played: the viewer `heard` it or `missed` it, or
 * its packets arrived and nothing shows that anything played them (`unsure`), or there was too little sound in it to tell (`quiet`). The
 * first window of a track has no packet count, and only shows that it `began`, with the node's word for when.
 */
function listened(call, sample, track) {
  const window = { participant: sample.participant, connection: sample.connection, samples: [sample], from: sample.start, to: sample.end };
  const owed = owedOf(call, window, track);
  if (!owed || owed.packets < FEW_PACKETS) return { word: "quiet", share: 0 };
  const taken = tracksOf(sample.row).filter((one) => one.kind === "audio" && owed.mids.has(String(one.mid)) && !UNPLAYED.has(String(one.playout)));
  const shareOf = (tracks) => tracks.reduce((total, one) => total + Number(one.packets ?? 0), 0) / owed.packets;
  const share = Math.min(1, shareOf(taken.filter(played)));
  if (share >= HEARD_SHARE) return { word: "heard", share };
  const begun = taken.find((one) => (one.packets ?? null) === null);
  if (begun) return { word: "began", share, at: subscriptionRows(call, window, track).findLast((row) => row.event === "sfu.subscription.started" && String(attr(row, "mid")) === String(begun.mid))?.time };
  return { word: shareOf(taken) >= HEARD_SHARE ? "unsure" : "missed", share };
}

/**
 * The stretch around a report in which the viewer did not hear a track, or undefined when it heard it by the time of the report. It goes
 * from the report's start, or the last window in which the track was heard since, to the first window that no longer shows it missing. A
 * window that the report falls in can begin in silence and end with sound: when the windows before it were silent too, the share of it that
 * played says when the sound came back.
 */
function unheard(call, report, from, track) {
  const stretch = { participant: report.participant, connection: report.row.connection, samples: [], from, to: report.at };
  let silent = false;
  for (const sample of call.samples.filter((one) => one.participant === report.participant && one.end > from)) {
    const listed = tracksOf(sample.row).length > 0 || number(sample.row, "recv_bitrate_kbps") === 0;
    const { word, share, at } = listened(call, sample, track);
    if (sample.start >= report.at && (!listed || word === "heard" || word === "unsure")) break;
    stretch.connection ??= sample.connection;
    if (word === "heard" && silent && sample.end > report.at) return { ...stretch, to: sample.end - share * (sample.end - sample.start) };
    if (word === "heard") stretch.from = sample.end;
    if (word === "missed") stretch.to = Math.max(stretch.to, sample.end);
    if (word === "began") stretch.to = Math.max(stretch.to, at ?? sample.start);
    silent = word === "missed" || (silent && word !== "heard");
  }
  return stretch.from < report.at ? stretch : undefined;
}

/** A microphone that was on and sent the node less than a quiet one does, while its publisher was connected and their other media arrived. */
function wentDead(call, track, span) {
  const { packets, ms } = intake(track, span);
  const dead = overlap({ from: track.rows[0].time, to: track.rows.at(-1).time }, span) > 0 && ms > 0 && packets < ms / KEEP_ALIVE_MS / 2;
  return dead && !quietDuring(call, track, span) && !during(downSpans(call, track.participant), span) && mediaOf(call).ingress.some((other) => other.connection === track.connection && other !== track && intake(other, span).packets >= FEW_PACKETS);
}

/** What a report's viewer missed, one entry for each publisher it did not hear, or undefined when the node measured no such track. */
function missedOf(call, report, thresholds) {
  const from = report.at - (report.event.duration_ms ?? 0);
  const tracks = mediaOf(call).ingress.filter((track) => track.kind === "audio" && track.source === report.event.source && track.participant !== report.participant);
  if (tracks.length === 0) return undefined;
  return tracks.flatMap((track) => {
    if (wentDead(call, track, { from, to: report.at })) return [{ track, dead: true, from, to: report.at }];
    // A stretch goes on after the report, so only a track that had something to hear at the time of the report starts one.
    const stretch = owedOf(call, { participant: report.participant, connection: report.row.connection, from, to: report.at }, track) && unheard(call, report, from, track);
    const owed = stretch && owedOf(call, stretch, track);
    return owed && missable([owed], thresholds).length > 0 ? [{ track: owed, stretch, from: stretch.from, to: stretch.to }] : [];
  });
}

/** The cause a report gives, by how far the receive got. */
function reportedCause({ event }) {
  const [stop, side] = RECEIVE_STOPS[event.receive_state] ?? [`the furthest receive state was ${event.receive_state ?? "not logged"}`, "unknown"];
  const detail = [event.media_error_kind && event.media_error_kind !== "unknown" ? `error ${event.media_error_kind}` : undefined, event.media_error_step ? `at ${event.media_error_step}` : undefined].filter(Boolean).join(" ");
  return cause(`${stop}${detail ? ` (${detail})` : ""}`, "receiving", side);
}

export const unheardText = ({ event }) => `could not hear the ${event.source.replace("_", " ")} for ${seconds(event.duration_ms ?? 0)} s`;

/** One finding for each track a viewer reported it could not hear and did miss, however many reports tell of it; a note for a report of nothing missed. */
export function stuckFindings(call, reports, thresholds) {
  const found = new Map();
  const notes = [];
  for (const report of reports) {
    const missed = missedOf(call, report, thresholds);
    if (missed === undefined) notes.push(finding("audio_stuck", report.participant, report.at, report.at, unheardText(report), reportedCause(report), [report.row]));
    else if (missed.length === 0) notes.push(finding("audio_stuck", report.participant, report.at, report.at, `reported that it ${unheardText(report)}, and missed no sound`, cause("the node had no more sound for it than its client played", "receiving", "client"), [report.row], true));
    for (const one of missed ?? []) {
      const key = [report.participant, one.track.connection, one.track.source, one.to].join("/");
      if (found.has(key)) found.get(key).reports.push(report);
      else found.set(key, { ...one, reports: [report] });
    }
  }
  return [...notes, ...[...found.values()].map((one) => missedFinding(call, one, thresholds))];
}

function missedFinding(call, { track, dead, stretch, from, to, reports }, thresholds) {
  const [report] = reports;
  const rows = reports.map((one) => one.row);
  if (dead) return finding("audio_stuck", report.participant, from, to, unheardText(report), cause(`${nameOf(track)} was on and sent the node nothing, while the rest of their media kept arriving`, "publishing", "client"), rows);
  const known = viewerDownCause(call, stretch) ?? unaskedCause(call, stretch, track, thresholds);
  return finding("audio_stuck", report.participant, from, to, `could not hear a track for ${seconds(to - from)} s and missed ${missedText(track)}`, known?.why ?? reportedCause(report), [...rows, ...(known?.rows ?? [])]);
}
