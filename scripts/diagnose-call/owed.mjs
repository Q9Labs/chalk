/**
 * What a viewer was owed while a run of its stats lasted, so that receiving little or nothing is a fault only when there was more to
 * receive. The node's own counters decide: a track counts while its packets reached the node, nobody held it, and the viewer's client
 * wanted it. Nobody owes a viewer a muted microphone, or a screen share while the viewer's tab is in the background.
 *
 * `source_inactive` settles nothing by itself. The node pauses a subscription with it whenever a source has nothing to forward: the
 * publisher held it (muted), closed it, or no packet of it arrived for 5 s (`activeWindow`, features/media/sfu/internal/media/tracks.go).
 * The first two are the publisher's choice. The third is a quiet screen share or an uplink that failed, and `lostUplink` tells those apart.
 */
import { downSpans, during, heldThrough, overlap, quietDuring, spansOf } from "./published.mjs";
import { fillerOf, mediaOf, middle } from "./quality.mjs";
import { attr, flag, number, participantHash, tracksOf } from "./rows.mjs";

/** The node writes a track's counters every 10 s while they move, so after a longer gap they moved only in the last of it. */
export const TICK_MS = 10_000;
const STILL_MS = TICK_MS * 1.5;
/** A voice sends a packet for each 20 ms of sound and, while it is quiet, one keep-alive each 400 ms, so its packets tell how long there was something to hear. */
const OPUS_FRAME_MS = 20;
export const KEEP_ALIVE_MS = 400;
/** Fewer packets than this over a run are the odd refresh of a still picture, too few to call a share of them missing. */
const FEW_PACKETS = 15;
/**
 * The share of a track's packets a viewer gets at least. One encoding arrives whole. Simulcast sends every layer to the node and one of
 * them to the viewer: over two days of production calls the low layer alone was about a quarter of the packets, and never under a tenth.
 */
const LEAST_SHARE = { single: 0.5, simulcast: 0.1 };
/** Camera pictures frozen for this share of a run are a fault. Production cameras that lost nothing froze for a hundredth of it, or never. */
const FROZEN_SHARE = 0.1;

const HIDDEN = new Set(["hidden", "background"]);
const SHOWN = new Set(["visible", "foreground"]);

const timeIn = (spans, span) => spans.reduce((total, on) => total + overlap(on, span), 0);

/**
 * What the node counted of a track in a span: its packets, and how much of the span the rows that counted them cover. Rows outside a span
 * count what came before and after it too, so they are read only when fewer than two lie inside. A track with no row before the span began
 * in it, from nothing.
 */
export function intake(track, span) {
  const inside = track.rows.filter((row) => row.time >= span.from && row.time <= span.to);
  const before = inside.length > 1 ? inside[0] : track.rows.findLast((row) => row.time <= span.from);
  const after = inside.length > 1 ? inside.at(-1) : (track.rows.find((row) => row.time >= span.to) ?? track.rows.at(-1));
  const from = before?.time ?? span.from;
  if (after.time <= from || (!before && after.time > span.to + TICK_MS)) return { packets: 0, ms: 0 };
  return { packets: number(after, "packets") - (before ? number(before, "packets") : 0), ms: Math.min(after.time - from, span.to - span.from) };
}

/**
 * Whether the viewer's page was out of sight at any time in the span. Its client then stops taking video and keeps the audio. A client
 * reports changes only, so a tab whose first one is `visible` was opened in the background. (An app says `foreground` at other times too.)
 */
export function awayDuring(call, run, span) {
  const sight = (row) => attr(row, "platform_state");
  const changes = call
    .rowsOf(run.participant)
    .filter((row) => row.event === "sdk.telemetry" && attr(row, "type") === "platform_changed" && (HIDDEN.has(sight(row)) || SHOWN.has(sight(row))))
    .sort((a, b) => call.happenedAt(a) - call.happenedAt(b));
  const opened = changes[0] && sight(changes[0]) === "visible" ? [{ from: -Infinity, to: call.happenedAt(changes[0]) }] : [];
  return during([...opened, ...spansOf(changes, { turnsOn: (row) => HIDDEN.has(sight(row)), turnsOff: (row) => SHOWN.has(sight(row)), timeOf: call.happenedAt })], span);
}

/** The node's rows of the viewer's subscriptions to one published track, in time order. */
export const subscriptionRows = (call, run, track) =>
  call.nodeEvents(run.connection).filter((row) => row.event.startsWith("sfu.subscription.") && attr(row, "source") === track.source && attr(row, "media_kind") === track.kind && participantHash(String(attr(row, "publisher_id"))) === track.participant);

/**
 * The spans in which the node had the viewer's subscription to the track paused for a reason: `viewer` when its own client asked, as it
 * does for a tile that is out of view, or `congestion` when the node held the track back.
 */
const pausedFor = (reason, call, run, track) =>
  spansOf(subscriptionRows(call, run, track), { turnsOn: (row) => row.event === "sfu.subscription.paused" && attr(row, "reason") === reason, turnsOff: (row) => ["sfu.subscription.paused", "sfu.subscription.resumed", "sfu.subscription.started"].includes(row.event) });

/** How many simulcast layers were sending between two rows of a track. A layer that is set up and sends nothing adds no packets. A node from before it logged the active ones names only those set up. */
const sending = (a, b) => Math.max(number(a, "layers_active") ?? 0, number(b, "layers_active") ?? 0) || (number(b, "layers") ?? 1);

/** The spans in which a track's packets reached the node, with how many a viewer can get of them and their bytes. A counter that fell was reset and says nothing. */
function arrivals(track) {
  return track.rows.slice(1).flatMap((b, at) => {
    const a = track.rows[at];
    const counted = number(b, "packets") - number(a, "packets");
    const packets = counted - fillerOf(a, b);
    const still = b.time - a.time > STILL_MS;
    return packets > 0 ? [{ from: still ? b.time - TICK_MS : a.time, to: b.time, packets, bytes: ((number(b, "bytes") - number(a, "bytes")) * packets) / counted, held: flag(b, "held") === true || (!still && flag(a, "held") === true), layers: sending(a, b) }] : [];
  });
}

/**
 * What the viewer was owed of one track during the run, or undefined when it was owed none: how long (`ms`), how long of that there was
 * something to see or hear (`contentMs`), how long of it the node held back for congestion (`heldBack`), the packets and bytes of it that
 * reached the node in that time, the simulcast layers that were sending, and the media ids the viewer's stats know it by. `ingress` is the
 * node's track.
 */
export function owedOf(call, run, track) {
  const [hidden, congested] = ["viewer", "congestion"].map((reason) => pausedFor(reason, call, run, track));
  const wanted = (span) => track.kind !== "video" || (!awayDuring(call, run, span) && !during(hidden, span));
  const owed = arrivals(track).filter((span) => overlap(span, run) > 0 && !span.held && !quietDuring(call, track, span) && wanted(span));
  if (owed.length === 0) return undefined;
  const reached = (name) => owed.reduce((total, span) => total + (span[name] * overlap(span, run)) / (span.to - span.from), 0);
  const ms = owed.reduce((total, span) => total + overlap(span, run), 0);
  const packets = reached("packets");
  return {
    ingress: track,
    participant: track.participant,
    connection: track.connection,
    source: track.source,
    kind: track.kind,
    ms,
    contentMs: track.kind === "audio" ? Math.min(ms, packets * OPUS_FRAME_MS) : packets < FEW_PACKETS ? 0 : ms,
    heldBack: owed.reduce((total, span) => total + timeIn(congested, { from: Math.max(span.from, run.from), to: Math.min(span.to, run.to) }), 0),
    packets,
    bytes: reached("bytes"),
    layers: Math.max(1, ...owed.map((span) => span.layers)),
    mids: new Set(subscriptionRows(call, run, track).map((row) => String(attr(row, "mid")))),
  };
}

/** Every track of the other Participants the viewer was owed during the run. */
export const owedTracks = (call, run) => mediaOf(call).ingress.flatMap((track) => (track.participant === run.participant ? [] : (owedOf(call, run, track) ?? [])));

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
 * The publisher's stats windows, more than `silence_ms` of each inside the run, in which its client sent more than `floor` kbps while it had
 * something neither muted nor closed, and at most `share` of it reached the node: the uplink failed. `source_inactive` is what the node
 * calls the case where nothing did. A client counts what it sends into a dead connection too, so a window in which the node had the
 * connection down does not count: that is the publisher's own lost connection, which its own findings tell.
 */
function lostWindows(call, run, participant, thresholds, { share = 0, floor = 0 } = {}) {
  const tracks = mediaOf(call).ingress.filter((track) => track.participant === participant);
  const down = downSpans(call, participant);
  return call.samples.filter((sample) => {
    const window = { from: sample.start, to: sample.end };
    const sent = number(sample.row, "send_bitrate_kbps");
    if (sample.participant !== participant || overlap(window, run) <= thresholds.silence_ms || !(sent > floor) || during(down, window)) return false;
    const intakeKbps = (8 * tracks.reduce((bytes, track) => bytes + intakeBytes(track, window), 0)) / (window.to - window.from);
    return tracks.some((track) => !quietDuring(call, track, window)) && intakeKbps <= sent * share;
  });
}

/** The first window in which nothing a publisher sent reached the node. */
export const lostUplink = (call, run, participant, thresholds) => lostWindows(call, run, participant, thresholds)[0];

/**
 * The first window of an uplink that lost at least half of what a publisher sent, for at least half of the run. A single such window is a
 * burst whose bytes the node counted in its next row, or the end of a camera that was turned off, and says nothing of a run of minutes.
 */
export function starvedUplink(call, run, participant, thresholds) {
  const lost = lostWindows(call, run, participant, thresholds, { share: LEAST_SHARE.single, floor: thresholds.starved_floor_kbps });
  return lost.reduce((ms, sample) => ms + overlap({ from: sample.start, to: sample.end }, run), 0) >= (run.to - run.from) / 2 ? lost[0] : undefined;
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

/** The tracks with more than `silence_ms` to see or hear, the most first. */
export const missable = (tracks, thresholds) => tracks.filter((track) => track.contentMs > thresholds.silence_ms).sort((a, b) => b.contentMs - a.contentMs);

/**
 * The senders that owed the run's viewer media: the node took in something of theirs the viewer wanted for longer than `silence_ms`, or
 * their client sent and none of it reached the node. A sender the node did not measure is taken at its client's word, for as long as
 * that client said it was sending.
 */
export function owingDuring(call, run, thresholds) {
  const owed = missable(owedTracks(call, run), thresholds);
  const measured = new Set(mediaOf(call).ingress.map((track) => track.participant));
  const saidSending = (sender) => call.samples.reduce((ms, one) => ms + (one.participant === sender && number(one.row, "send_bitrate_kbps") > 0 ? overlap({ from: one.start, to: one.end }, run) : 0), 0);
  return new Set([...sendersDuring(call, run)].filter((sender) => (!measured.has(sender) && saidSending(sender) > thresholds.silence_ms) || unmeasured(call, run, sender) || owed.some((track) => track.participant === sender) || lostUplink(call, run, sender, thresholds)));
}

/** What the viewer's stats counted in a span, `count(sample)` for each window: one that lies half inside the span counts for half. */
const countedIn = (run, span, count) => run.samples.reduce((total, sample) => total + (count(sample) * overlap({ from: sample.start, to: sample.end }, span)) / (sample.end - sample.start), 0);

/**
 * Whether the viewer got less than its least share of a track in a span of the run: too few of its packets or bytes arrived. Packets alone
 * do not tell, because the node probes a slow link with empty ones. `by` lays the span that much later on the node's rows.
 */
function fellShort(call, run, track, span, by = 0) {
  const owed = owedOf(call, { ...run, from: span.from + by, to: span.to + by }, track.ingress);
  if (!owed) return false;
  const packets = countedIn(run, span, (sample) => tracksOf(sample.row).reduce((total, one) => total + (one.kind === "video" && track.mids.has(String(one.mid)) ? Number(one.packets ?? 0) : 0), 0));
  if (track.layers > 1) return packets < owed.packets * LEAST_SHARE.simulcast;
  const bytes = countedIn(run, span, (sample) => (number(sample.row, "recv_bitrate_kbps") * (sample.end - sample.start)) / 8);
  return packets < owed.packets * LEAST_SHARE.single || bytes < owed.bytes * LEAST_SHARE.single;
}

/**
 * Whether the viewer missed most of a track it was owed. A client's windows can sit up to a row's length before or after the node's rows of
 * the same packets, so a loss has to show over the whole run however the two are laid on each other. The bursts that end a quiet run lie
 * at both its edges, so it has to show over the middle of the run too.
 */
const missedMost = (call, run, inside, track) => [-TICK_MS, 0, TICK_MS].every((by) => fellShort(call, run, track, run, by)) && fellShort(call, run, track, inside);

/**
 * Whether a run of little video was less than there was to get: the viewer missed most of a track that reached the node, its camera
 * pictures froze, or a sender's video never reached the node. A freeze counts only for cameras. A screen share sends a frame when the
 * screen changes, and the browser calls the wait between two of them a freeze: nine in ten windows of production screen shares that
 * lost nothing report one. Where the node measured no video, the best sender's own bitrate stands in for what there was.
 *
 * The node's rows and the client's windows do not line up, so a slide that changed as the run began or ended may have reached the viewer
 * just outside it. Only a track that the node took in a row's length inside the run counts as owed.
 */
export function shortOfVideo(call, run, sender, thresholds) {
  const inside = { ...run, from: run.from + TICK_MS, to: run.to - TICK_MS };
  const tracks = owedTracks(call, inside).filter((track) => track.kind === "video");
  const lasting = (track) => track.contentMs > thresholds.silence_ms;
  // The node's own word that it held a track back most of the time needs no counters from the client.
  if (tracks.some((track) => lasting(track) && track.heldBack > track.ms / 2)) return true;
  const unlisted = tracks.length > 0 && run.samples.some((sample) => tracksOf(sample.row).length === 0);
  const measured = mediaOf(call).ingress.some((track) => track.kind === "video" && track.participant !== run.participant);
  if (!measured || unlisted) return sender !== undefined && middle(run.samples.map((sample) => number(sample.row, "recv_bitrate_kbps"))) < sender.kbps * LEAST_SHARE.single;
  if (tracks.some((track) => lasting(track) && missedMost(call, run, inside, track))) return true;
  const frozen = run.samples.reduce((total, sample) => total + (number(sample.row, "freeze_ms") ?? 0), 0);
  if (frozen >= (run.to - run.from) * FROZEN_SHARE && tracks.length > 0 && tracks.every((track) => track.source === "camera")) return true;
  return [...sendersDuring(call, run)].some((one) => starvedUplink(call, run, one, thresholds));
}
