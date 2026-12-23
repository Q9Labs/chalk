/**
 * What a viewer was owed while a run of its stats lasted, so that receiving little or nothing is a fault only when there was more to
 * receive. The node's own counters decide: a track counts while its packets reached the node, nobody held it, and the viewer's client
 * wanted it. Nobody owes a viewer a muted microphone, or a screen share while the viewer's tab is in the background.
 *
 * `source_inactive` settles nothing by itself. The node pauses a subscription with it whenever a source has nothing to forward: the
 * publisher held it (muted), closed it, or no packet of it arrived for 5 s (`activeWindow`, features/media/sfu/internal/media/tracks.go).
 * The first two are the publisher's choice. The third is a quiet screen share or an uplink that failed, and `lostUplink` tells those apart.
 */
import { tracksOf } from "./audio.mjs";
import { mediaOf, middle } from "./quality.mjs";
import { attr, flag, number, participantHash } from "./rows.mjs";

/** The node writes a track's counters every 10 s while they move, so after a longer gap they moved only in the last of it. */
const TICK_MS = 10_000;
const STILL_MS = 35_000;
/** Fewer packets than this over a run are the odd refresh of a still picture, too few to call a share of them missing. */
const FEW_PACKETS = 15;
/**
 * The share of a track's packets a viewer gets at least. One encoding arrives whole. Simulcast sends every layer to the node and one of
 * them to the viewer: over two days of production calls the low layer alone was about a quarter of the packets, and never under a tenth.
 */
const LEAST_SHARE = { single: 0.5, simulcast: 0.1 };
/** Camera pictures frozen for this share of a run are a fault. Production cameras that lost nothing froze for a hundredth of it, or never. */
const FROZEN_SHARE = 0.1;

const overlap = (a, b) => Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from));
const PUBLICATION_EVENTS = new Set(["sfu.publication.started", "sfu.publication.stopped", "sfu.publication.held"]);
const HIDDEN = new Set(["hidden", "background"]);
const SHOWN = new Set(["visible", "foreground"]);

/** Whether a state that `turnsOn` and `turnsOff` rows switch was on at any time in the span. The rows are in time order. */
function onDuring(rows, span, { turnsOn, turnsOff, timeOf = (row) => row.time }) {
  let on = false;
  for (const row of rows) {
    const time = timeOf(row);
    if (time > span.to) break;
    if (time > span.from && on) return true;
    if (turnsOn(row)) on = true;
    else if (turnsOff(row)) on = false;
  }
  return on;
}

/**
 * Whether the publisher held (muted) or closed a track at any time in the span. A track that ends with its whole session
 * (`session_closed`) was open until then: the publisher may have dropped, so its last moments are not a choice.
 */
function quietDuring(call, track, span) {
  const stopped = (row) => row.event === "sfu.publication.stopped" && (attr(row, "reason") !== "session_closed" || row.time <= span.from);
  const rows = call.nodeEvents(track.connection).filter((row) => PUBLICATION_EVENTS.has(row.event) && attr(row, "source") === track.source && attr(row, "media_kind") === track.kind);
  return onDuring(rows, span, { turnsOn: (row) => stopped(row) || (row.event === "sfu.publication.held" && flag(row, "held") === true), turnsOff: (row) => row.event !== "sfu.publication.stopped" });
}

/** Whether the viewer's page was out of sight at any time in the span. Its client then stops taking video and keeps the audio. */
const awayDuring = (call, run, span) =>
  onDuring(
    call.rows.filter((row) => row.participant === run.participant && attr(row, "type") === "platform_changed").sort((a, b) => call.happenedAt(a) - call.happenedAt(b)),
    span,
    { turnsOn: (row) => HIDDEN.has(attr(row, "platform_state")), turnsOff: (row) => SHOWN.has(attr(row, "platform_state")), timeOf: call.happenedAt },
  );

/** The node's rows of the viewer's subscriptions to one published track, in time order. */
const subscriptionRows = (call, run, track) => call.nodeEvents(run.connection).filter((row) => row.event.startsWith("sfu.subscription.") && attr(row, "source") === track.source && attr(row, "media_kind") === track.kind && participantHash(String(attr(row, "publisher_id"))) === track.participant);

/**
 * Whether the node had the viewer's subscription to the track paused for a reason at any time in the span: `viewer` when its own client
 * asked, as it does for a tile that is out of view, or `congestion` when the node held the track back.
 */
const pausedFor = (reason, call, run, track, span) =>
  onDuring(subscriptionRows(call, run, track), span, { turnsOn: (row) => row.event === "sfu.subscription.paused" && attr(row, "reason") === reason, turnsOff: (row) => ["sfu.subscription.paused", "sfu.subscription.resumed", "sfu.subscription.started"].includes(row.event) });

/** The spans in which a track's packets reached the node, with how many did and their bytes. A counter that fell was reset and says nothing. */
function arrivals(track) {
  return track.rows.slice(1).flatMap((b, at) => {
    const a = track.rows[at];
    const packets = number(b, "packets") - number(a, "packets");
    const still = b.time - a.time > STILL_MS;
    return packets > 0 ? [{ from: still ? b.time - TICK_MS : a.time, to: b.time, packets, bytes: number(b, "bytes") - number(a, "bytes"), held: flag(b, "held") === true || (!still && flag(a, "held") === true), layers: number(b, "layers") ?? 1 }] : [];
  });
}

/**
 * The tracks of other Participants the viewer was owed during the run: how long each was owed (`ms`), how long of that the node held it
 * back for congestion (`heldBack`), the packets and bytes of it that reached the node in that time, its simulcast layers, and the media
 * ids the viewer's stats know it by.
 */
export function owedTracks(call, run) {
  return mediaOf(call)
    .ingress.filter((track) => track.participant !== run.participant)
    .map((track) => {
      const wanted = (span) => track.kind !== "video" || (!awayDuring(call, run, span) && !pausedFor("viewer", call, run, track, span));
      const owed = arrivals(track).filter((span) => overlap(span, run) > 0 && !span.held && !quietDuring(call, track, span) && wanted(span));
      const reached = (name) => owed.reduce((total, span) => total + (span[name] * overlap(span, run)) / (span.to - span.from), 0);
      const lasted = (spans) => spans.reduce((total, span) => total + overlap(span, run), 0);
      return {
        participant: track.participant,
        source: track.source,
        kind: track.kind,
        ms: lasted(owed),
        heldBack: lasted(owed.filter((span) => pausedFor("congestion", call, run, track, span))),
        packets: reached("packets"),
        bytes: reached("bytes"),
        layers: Math.max(1, ...owed.map((span) => span.layers)),
        mids: new Set(subscriptionRows(call, run, track).map((row) => String(attr(row, "mid")))),
      };
    })
    .filter((track) => track.ms > 0);
}

/** The most the node can have taken in of a track during a window: its bytes between the rows around the window. */
function intakeBytes(track, window) {
  const rows = track.rows.filter((row) => row.time <= window.to + TICK_MS);
  const before = rows.findLast((row) => row.time <= window.from);
  const after = rows.find((row) => row.time >= window.to) ?? rows.at(-1);
  const grown = (name) => (after ? number(after, name) : 0) - (before ? number(before, name) : 0);
  if (grown("packets") <= 0) return 0;
  return Number.isFinite(grown("bytes")) ? grown("bytes") : Infinity;
}

/**
 * A publisher's stats window, more than `silence_ms` of it inside the run, in which its client sent more than `floor` kbps while it had
 * something neither muted nor closed, and at most `share` of it reached the node: the uplink failed. `source_inactive` is what the node
 * calls the case where nothing did.
 */
export function lostUplink(call, run, participant, thresholds, { share = 0, floor = 0 } = {}) {
  const tracks = mediaOf(call).ingress.filter((track) => track.participant === participant);
  return call.samples.find((sample) => {
    const window = { from: sample.start, to: sample.end };
    const sent = number(sample.row, "send_bitrate_kbps");
    if (sample.participant !== participant || overlap(window, run) <= thresholds.silence_ms || !(sent > floor)) return false;
    const intakeKbps = (8 * tracks.reduce((bytes, track) => bytes + intakeBytes(track, window), 0)) / (window.to - window.from);
    return tracks.some((track) => !quietDuring(call, track, window)) && intakeKbps <= sent * share;
  });
}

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

/** Participants other than `run`'s whose samples overlap it with a sender above zero, leaving out any who held everything they published. */
export function sendersDuring(call, run) {
  const sending = call.samples.filter((sample) => sample.participant !== run.participant && sample.end > run.from && sample.start < run.to && number(sample.row, "send_bitrate_kbps") > 0);
  return new Set(sending.map((sample) => sample.participant).filter((participant) => !heldThrough(call, participant, run)));
}

/** Whether a sender had a track open in the run, neither muted nor closed, that the node wrote no counters for. */
const unmeasured = (call, run, sender) =>
  call.rows.some((row) => {
    if (row.event !== "sfu.publication.started" || row.participant !== sender || row.time >= run.to) return false;
    const track = { connection: row.connection, source: attr(row, "source"), kind: attr(row, "media_kind") };
    const counted = mediaOf(call).ingress.some((other) => other.connection === track.connection && other.source === track.source && other.kind === track.kind);
    return !counted && !quietDuring(call, track, { from: Math.max(row.time, run.from), to: run.to });
  });

/**
 * The senders that owed the run's viewer media: the node took in something of theirs the viewer wanted for longer than `silence_ms`, or
 * their client sent and none of it reached the node. A sender the node did not measure is taken at its client's word.
 */
export function owingDuring(call, run, thresholds) {
  const owed = owedTracks(call, run).filter((track) => track.ms > thresholds.silence_ms);
  const measured = new Set(mediaOf(call).ingress.map((track) => track.participant));
  return new Set([...sendersDuring(call, run)].filter((sender) => !measured.has(sender) || unmeasured(call, run, sender) || owed.some((track) => track.participant === sender) || lostUplink(call, run, sender, thresholds)));
}

/**
 * Whether the viewer missed most of a track it was owed, of which its client counted `got` packets: the node held the track back most of
 * the time, or too few of its packets or bytes arrived. Packets alone do not tell, because the node probes a slow link with empty ones.
 */
function missedMost(run, track, got) {
  if (track.heldBack > track.ms / 2) return true;
  if (track.layers > 1) return got < track.packets * LEAST_SHARE.simulcast;
  const bytes = run.samples.reduce((total, sample) => total + (number(sample.row, "recv_bitrate_kbps") * (sample.end - sample.start)) / 8, 0);
  return got < track.packets * LEAST_SHARE.single || bytes < track.bytes * LEAST_SHARE.single;
}

/** The run's packets of a track as the viewer's stats counted them, or undefined when a sample does not list its tracks. */
function receivedPackets(run, track) {
  const listed = run.samples.map((sample) => tracksOf(sample.row));
  if (listed.some((tracks) => tracks.length === 0)) return undefined;
  return listed.flat().reduce((total, one) => total + (one.kind === "video" && track.mids.has(String(one.mid)) ? Number(one.packets ?? 0) : 0), 0);
}

/**
 * Whether a run of little video was less than there was to get: the viewer missed most of a track that reached the node, its camera
 * pictures froze, or a sender's video never reached the node. A freeze counts only for cameras. A screen share sends a frame when the
 * screen changes, and the browser calls the wait between two of them a freeze: nine in ten windows of production screen shares that
 * lost nothing report one. Where the node measured no video, the best sender's own bitrate stands in for what there was.
 */
export function shortOfVideo(call, run, sender, thresholds) {
  const tracks = owedTracks(call, run).filter((track) => track.kind === "video");
  const received = tracks.map((track) => receivedPackets(run, track));
  const measured = mediaOf(call).ingress.some((track) => track.kind === "video" && track.participant !== run.participant);
  if (!measured || received.includes(undefined)) return sender !== undefined && middle(run.samples.map((sample) => number(sample.row, "recv_bitrate_kbps"))) < sender.kbps * LEAST_SHARE.single;
  const lasting = (track) => track.ms > thresholds.silence_ms && track.packets >= FEW_PACKETS;
  if (tracks.some((track, at) => lasting(track) && missedMost(run, track, received[at]))) return true;
  const frozen = run.samples.reduce((total, sample) => total + (number(sample.row, "freeze_ms") ?? 0), 0);
  if (frozen >= (run.to - run.from) * FROZEN_SHARE && tracks.length > 0 && tracks.every((track) => track.source === "camera")) return true;
  return [...sendersDuring(call, run)].some((one) => lostUplink(call, run, one, thresholds, { share: LEAST_SHARE.single, floor: thresholds.starved_floor_kbps }));
}
