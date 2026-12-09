// @ts-check
// A client diagnostic the API relays keeps most of its fields in a `chalk-evidence-v2:` body and names its seat only by
// participant_id_hash. The live World reads both, so the row becomes an observation of the right seat. Every id and row is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { participantHash } from "../rows.mjs";
import { liveWorld, unwrapRow } from "./world.mjs";

const TENANT = "0e300000-0000-4000-8000-000000000001";
const EPISODE = "0e300000-0000-4000-8000-000000000002";
const SEAT = "0e300000-0000-4000-8000-0000000000a1";
const START = Date.parse("2026-01-05T10:00:00Z");
const END = START + 30 * 60_000;
const iso = (/** @type {number} */ at) => new Date(at).toISOString();
/** @type {import("./world.mjs").DbEpisode} */
const DB = /** @type {any} */ ({
  episode: { id: EPISODE, tenant: TENANT, space: "0e300000-0000-4000-8000-000000000003", created_at: iso(START), started_at: iso(START), ended_at: iso(END), end_reason: "ended_by_participant" },
  tenant: { id: TENANT, name: "Synthetic" },
  seats: [{ participant: SEAT, name: "Guest", role: "participant", capabilities: ["publishAudio"], generation: 1, connection: null, created_at: iso(START), joined_at: null, left_at: iso(START + 60_000), account: null, identity: null, metadata: null }],
});
const SOURCE = "0e300000-0000-4000-8000-0000000000f1";
/** The telemetry ledger stored the row's seq, so it is evidence. */
const LEDGER = { tenant_id: TENANT, episode_id: EPISODE, sources: [{ source_id: SOURCE, watermark: { tenant_id: TENANT, participants: [SEAT], episodes: [EPISODE], next_seq: 10, end: "closed", stored: [{ from: 0, to: 10 }] }, gaps: [] }] };
/** A relayed SDK diagnostic as Axiom stores it. @param {string} hash @param {Record<string, unknown>} evidence */
const relayed = (hash, evidence) => ({
  _time: iso(START + 20_000),
  service: { name: "chalk-api" },
  body: `chalk-evidence-v2:${JSON.stringify({ type: "sync_connect_failed", participant_id_hash: hash, event_id: "0e300000-0000-4000-8000-0000000000e1", source_id: SOURCE, seq: 7, elapsed_ms: 4000, received_at: iso(START + 20_000), code: "sync_connect_failed", close_code: "1006", ...evidence })}`,
  attributes: { event: "sdk.telemetry", tenant_id: TENANT, episode_id: EPISODE },
});

test("a relayed row's evidence body fills its fields, and a column wins over the same field in the body", () => {
  const row = unwrapRow(relayed("h", { episode_id: "from-body" }));
  assert.equal(row.close_code, "1006");
  assert.equal(row.episode_id, EPISODE);
  assert.equal(unwrapRow({ body: "chalk-evidence-v2:{not json", attributes: { event: "x" } }).event, "x", "a body that does not parse adds nothing");
});

test("a relayed row named only by its seat's hash becomes that seat's observation; an unknown hash names no seat", () => {
  const observed = (/** @type {string} */ hash) => {
    const { world } = liveWorld({ db: DB, ledger: /** @type {any} */ (LEDGER), rows: [relayed(hash, {})], asof_ms: END + 60_000 });
    return Object.values(world.evidence)[0]
      .observations.filter((one) => one.fact === "join.sync_dial")
      .map((one) => one.subject.participant);
  };
  assert.deepEqual(observed(participantHash(SEAT)), [SEAT]);
  assert.deepEqual(observed(participantHash("someone else")), [undefined], "a hash no declared seat has leaves the row unnamed");
});

test("a received client diagnostic the adapter placed is read, so the seat's watermark has no unread gap at its seq", () => {
  const timed = (/** @type {number} */ seq) => ({
    _time: iso(START + 30_000),
    service: { name: "chalk-api" },
    attributes: { kind: "fact", name: "client.call_ended", event_id: `0e300000-0000-4000-8000-00000000000${seq}`, tenant_id: TENANT, episode_id: EPISODE, participant_id: SEAT, source_id: SOURCE, seq, est_server_ms: START + 10_000 * (seq + 1), clock_err_ms: 40, end_reason: "left" },
  });
  const stats = relayed(participantHash(SEAT), { type: "call_stats", seq: 1, rtt_ms: 84, code: undefined, close_code: undefined });
  const ledger = { ...LEDGER, sources: [{ ...LEDGER.sources[0], watermark: { ...LEDGER.sources[0].watermark, next_seq: 3, stored: [{ from: 0, to: 3 }] } }] };
  const { world } = liveWorld({ db: DB, ledger: /** @type {any} */ (ledger), rows: [timed(0), stats, timed(2)], asof_ms: END + 60_000 });
  const marks = Object.values(world.evidence)[0].watermarks.filter((mark) => mark.source === "client");
  assert.deepEqual(
    marks.flatMap((mark) => mark.evidence_gaps),
    [],
  );
});

test("a received diagnostic's uncertain window does not stretch its page load's coverage back over time no source covered", () => {
  const LATER = "0e300000-0000-4000-8000-0000000000f2";
  const source = (/** @type {string} */ id) => ({ source_id: id, watermark: { tenant_id: TENANT, participants: [SEAT], episodes: [EPISODE], next_seq: 2, end: "closed", stored: [{ from: 0, to: 2 }] }, gaps: [] });
  const timed = (/** @type {string} */ id, /** @type {number} */ seq, /** @type {number} */ at) => ({
    _time: iso(at),
    service: { name: "chalk-api" },
    attributes: { kind: "fact", name: "client.call_ended", event_id: `0e300000-0000-4000-8000-0000000${id.slice(-2)}${seq}00`, tenant_id: TENANT, episode_id: EPISODE, participant_id: SEAT, source_id: id, seq, est_server_ms: at, clock_err_ms: 0, end_reason: "left" },
  });
  const stats = { ...relayed(participantHash(SEAT), { type: "call_stats", source_id: LATER, seq: 0, rtt_ms: 84, code: undefined, close_code: undefined, received_at: iso(START + 900_000) }) };
  const rows = [timed(SOURCE, 0, START + 100_000), timed(SOURCE, 1, START + 200_000), stats, timed(LATER, 1, START + 1_000_000)];
  const db = /** @type {any} */ ({ ...DB, seats: [{ ...DB.seats[0], left_at: iso(START + 1_200_000) }] });
  const { world } = liveWorld({ db, ledger: /** @type {any} */ ({ tenant_id: TENANT, episode_id: EPISODE, sources: [source(SOURCE), source(LATER)] }), rows, asof_ms: END + 60_000 });
  const mark = Object.values(world.evidence)[0].watermarks.find((one) => one.source === "client");
  assert.ok(
    mark?.evidence_gaps.some((gap) => gap.from_ms <= START + 200_000 && (gap.to_ms === null || gap.to_ms >= START + 900_000)),
    `the time between the first page load's close and the second's first timed row stays uncovered: ${JSON.stringify(mark)}`,
  );
});

test("a server log line keeps its Axiom row query through the live World's placement", () => {
  const line = { _time: iso(START + 5_000), _rowId: "0abc:1", service: { name: "chalk-sfu" }, attributes: { event: "sfu.publication.held", tenant_id: TENANT, episode_id: EPISODE, participant_id: SEAT, connection_id: "mc-1", source: "microphone", media_kind: "audio", held: false, unmute_seq: 1 } };
  const { world } = liveWorld({ db: DB, ledger: /** @type {any} */ (LEDGER), rows: [line], asof_ms: END + 60_000 });
  const queries = Object.values(world.evidence)[0]
    .observations.filter((one) => one.id === "0abc:1")
    .map((one) => one.query);
  assert.ok(queries.length > 0);
  for (const query of queries) assert.equal(query, 'axiom <api-log-dataset> | where _rowId == "0abc:1"', "the id is Axiom metadata, not text a search can find");
});

test("a gap whose later reports were all placed by receipt ends by their receipt, so it does not spill into a rejoin", () => {
  const LATER = "0e300000-0000-4000-8000-0000000000f3";
  const source = (/** @type {string} */ id, /** @type {number} */ next) => ({ source_id: id, watermark: { tenant_id: TENANT, participants: [SEAT], episodes: [EPISODE], next_seq: next, end: "closed", stored: [{ from: 0, to: next }] }, gaps: [] });
  const timed = (/** @type {string} */ id, /** @type {number} */ seq, /** @type {number} */ at) => ({
    _time: iso(at),
    service: { name: "chalk-api" },
    attributes: { kind: "fact", name: "client.call_ended", event_id: `0e300000-0000-4000-8000-0000000${id.slice(-2)}${seq}00`, tenant_id: TENANT, episode_id: EPISODE, participant_id: SEAT, source_id: id, seq, est_server_ms: at, clock_err_ms: 0, end_reason: "left" },
  });
  // The first page load lost seq 1; its seq 2 is a stats report the API received at +60 s. The rejoin is fully recorded from +180 s.
  const stats = relayed(participantHash(SEAT), { type: "call_stats", seq: 2, rtt_ms: 84, code: undefined, close_code: undefined, received_at: iso(START + 60_000) });
  const rows = [timed(SOURCE, 0, START + 10_000), stats, timed(LATER, 0, START + 180_000), timed(LATER, 1, START + 600_000)];
  const db = /** @type {any} */ ({ ...DB, seats: [{ ...DB.seats[0], left_at: iso(START + 600_000) }] });
  const { world } = liveWorld({ db, ledger: /** @type {any} */ ({ tenant_id: TENANT, episode_id: EPISODE, sources: [source(SOURCE, 3), source(LATER, 2)] }), rows, asof_ms: END + 60_000 });
  const mark = Object.values(world.evidence)[0].watermarks.find((one) => one.source === "client");
  const lost = mark?.evidence_gaps.filter((gap) => gap.reason.startsWith("unread seq 1..2")) ?? [];
  assert.equal(lost.length, 1, JSON.stringify(mark));
  assert.ok(lost[0].to_ms !== null && lost[0].to_ms <= START + 60_001, `the lost seq happened before seq 2 was received: ${JSON.stringify(lost[0])}`);
});
