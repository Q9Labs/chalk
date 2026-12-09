// @ts-check
// fallow-ignore-file complexity -- decide branches once per kind of evidence; join-sync-unreachable.test.mjs covers each branch, which the CRAP estimate cannot see.
/**
 * join.sync_unreachable: a seat's client showed the join-failed screen, gave up with a Sync failure code, and its Sync sockets had
 * kept failing before Sync startup completed. The SDK reports a socket failed while it was still connecting or recovering, which
 * includes a socket that got Sync's welcome and dropped before its initial state loaded, so the finding never says Sync was silent.
 *
 * The witnesses are in areas/join.json and areas/end.json: `end.client_screen` (the end screen the client chose), `join.failure_code`
 * (the code the SDK gave up with, which names the failed layer), `join.sync_dial` (each Sync socket the client dialled that failed,
 * from the SDK's sync_connect_failed diagnostic) and `join.media_path` (a stats window with a round trip on the selected ICE pair,
 * which only a STUN answer sets). A seat whose client never showed join_failed passes, and so does one whose client gave up with a
 * code of another layer: Sync and media start together, so a dial can fail and the join still fail on media. A join_failed screen
 * with a Sync failure code and failed Sync dials before it is the finding, and it cites the screen, so the failure is explained; a
 * media path that answered meanwhile says the browser's network reached the SFU. A join_failed screen with no failure code or no
 * failed dial witnessed is unknown. Dials and stats count only from the page load
 * that showed the screen (its telemetry `source_id`): a reload that resumes the seat is another client with its own sockets.
 */

/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Declaration} Declaration */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Seat} Seat */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").DecideInput} DecideInput */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Decision} Decision */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Observation} Observation */

export const symptom = "join.sync_unreachable";

/** The client chooses its end screen as it gives up, and the API ends the seat on its own clock, so the screen can land just after the seat ended. */
export const settle_ms = 60_000;

export const expected = "a seat's join does not fail on Sync sockets that fail before Sync startup completes";

/** A seat whose client never chose an end screen in a complete read never showed join_failed. */
export const healthy_absent = ["end.client_screen"];

/** @param {Declaration} declaration @param {Seat | null} seat */
export const applies = (declaration, seat) => declaration.kind === "episode" && seat !== null;

/** The SDK's failure codes for Sync (connection/lifecycle.ts): every one starts `sync_`. */
const SYNC_CODE = /^sync_/u;

/**
 * The SDK's error and close reports of one socket come in the same instant of the client's clock (production: 0 to 1 ms apart). Its
 * next socket opens after a reconnect delay of hundreds of milliseconds, so a timed-out socket and the next one's fast close are not
 * this close.
 */
const SAME_SOCKET_MS = 10;

/** Whether two of a page load's dial reports are the same socket's. @param {Readonly<Observation>} a @param {Readonly<Observation>} b */
const sameSocket = (a, b) => (a.value.attempt !== undefined && b.value.attempt !== undefined ? a.value.attempt === b.value.attempt : Math.abs(Number(a.value.elapsed_ms) - Number(b.value.elapsed_ms)) <= SAME_SOCKET_MS);

/**
 * One dial report per socket. A socket that errors and then closes is reported first with no close code, then with it, so a report with
 * no close code that the same socket's close report follows (next by seq) is that socket's, and the close report counts it.
 * @param {readonly Readonly<Observation>[]} dials one page load's dial reports
 */
function sockets(dials) {
  const order = [...dials].sort((a, b) => Number(a.value.seq ?? a.value.elapsed_ms) - Number(b.value.seq ?? b.value.elapsed_ms));
  return order.filter((dial, n) => {
    const next = order[n + 1];
    return !(dial.value.close_code === undefined && next !== undefined && next.value.close_code !== undefined && sameSocket(dial, next));
  });
}

/** @param {readonly unknown[]} all */
const socketCount = (all) => `${all.length} Sync socket${all.length === 1 ? "" : "s"}`;

/** Each close code with how many dials closed with it. @param {readonly Readonly<Observation>[]} dials */
const closes = (dials) => [...Map.groupBy(dials, (o) => String(o.value.close_code ?? "none"))].map(([code, all]) => `close ${code} x${all.length}`).join(", ");

/**
 * The observations of a fact from the page load (`source_id`) that showed `failed`, recorded before its screen (by its own `seq`); none
 * when the screen names no page load.
 * @param {DecideInput["readings"][string]} reading
 * @param {Readonly<Observation>} failed
 */
const fromLoad = (reading, failed) => (reading.kind !== "present" ? [] : reading.observations.filter((o) => failed.value.source_id !== undefined && o.value.source_id === failed.value.source_id && before(o, failed)));

/**
 * Whether the page load recorded `o` before its screen. A received report's window reaches back to the Episode's start, so only the
 * page load's own `seq` can order it: a report with none is left out, and the screen it would have explained stays unknown.
 * @param {Readonly<Observation>} o @param {Readonly<Observation>} failed
 */
const before = (o, failed) => typeof o.value.seq === "number" && typeof failed.value.seq === "number" && o.value.seq < failed.value.seq;

/**
 * @param {DecideInput} input
 * @returns {Decision}
 */
export function decide({ readings, window }) {
  const screen = readings["end.client_screen"];
  if (screen.kind === "unknown") return { status: "unknown", reason: "the seat's end screen is not witnessed" };
  const failed = screen.kind === "present" ? screen.observations.find((o) => o.claim === "join_failed") : undefined;
  if (!failed) return { status: "pass" };
  const codes = fromLoad(readings["join.failure_code"], failed);
  if (codes.length === 0) return { status: "unknown", reason: "the join failed with no failure code witnessed" };
  const sync = codes.filter((o) => SYNC_CODE.test(String(o.claim)));
  if (sync.length === 0) return { status: "pass" };
  const dials = fromLoad(readings["join.sync_dial"], failed);
  if (dials.length === 0) return { status: "unknown", reason: "the join failed with no failed Sync dial witnessed before it" };
  return finding({ failed, codes: sync, dials, socketDials: sockets(dials), paths: fromLoad(readings["join.media_path"], failed) }, window.from_ms);
}

/**
 * @param {{ failed: Readonly<Observation>, codes: readonly Readonly<Observation>[], dials: readonly Readonly<Observation>[],
 *   socketDials: readonly Readonly<Observation>[], paths: readonly Readonly<Observation>[] }} seen the join_failed screen; the page load's
 *   Sync failure codes; its failed Sync dial reports, all cited; one report per socket, which the counts come from; its stats windows
 *   with an answered ICE path
 * @param {number} seatFrom the seat's start: the uploads authenticated as the seat, so nothing they report came before it
 * @returns {Decision}
 */
function finding({ failed, codes, dials, socketDials, paths }, seatFrom) {
  const window = { from_ms: Math.max(seatFrom, Math.min(...dials.map((o) => o.window.from_ms))), to_ms: failed.window.to_ms };
  const path = paths.map((o) => ({ text: `the ICE path to the SFU answered meanwhile (round trip ${Math.round(Math.min(...paths.map((one) => Number(one.claim))))} ms)`, evidence: paths.map((one) => one.id), window, absent: null }));
  return {
    status: "finding",
    outcome: "broken",
    window,
    hop: "sync_connect",
    // Sync server rows are not witnessed, so whether a proxy, the Tunnel or Sync cut the socket is not proved.
    module: "unknown",
    reason: null,
    upstream: "witnessed",
    observed: `${socketCount(socketDials)} failed before Sync startup completed (${closes(socketDials)}), then the client gave up with ${[...new Set(codes.map((o) => o.claim))].join(",")} and showed join_failed`,
    facts: [
      { text: `${socketCount(socketDials)} failed: ${closes(socketDials)}`, evidence: dials.map((o) => o.id), window, absent: null },
      ...path.slice(0, 1),
      { text: `the client gave up with ${[...new Set(codes.map((o) => o.claim))].join(",")}`, evidence: codes.map((o) => o.id), window, absent: null },
      { text: "the client showed the join_failed screen", evidence: [failed.id], window: failed.window, absent: null },
    ],
    hypothesis: paths.length > 0 ? { text: "the path to Sync (a proxy, the Tunnel or Sync itself) cut the socket while the browser's network reached the SFU", falsified_by: "a Sync server row accepting one of these sockets" } : null,
    falsify: { absence: null, attribution: "a Sync socket of this seat that opened before the join failed" },
  };
}
