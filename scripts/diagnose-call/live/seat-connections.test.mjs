// @ts-check
// A seat whose media connection the API replaced: Postgres keeps only the current one (and none once the seat left), so the live
// declaration takes every connection the SFU registered under the API's scope for the seat. Every id and row here is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { liveWorld } from "./world.mjs";

const TENANT = "0e200000-0000-4000-8000-000000000001";
const EPISODE = "0e200000-0000-4000-8000-000000000002";
const SEAT = "0e200000-0000-4000-8000-0000000000a1";
const OTHER = "0e200000-0000-4000-8000-0000000000b2";
const START = Date.parse("2026-01-05T10:00:00Z");
const END = START + 30 * 60_000;
const iso = (/** @type {number} */ at) => new Date(at).toISOString();
const seat = (/** @type {string} */ participant, /** @type {string | null} */ connection) => ({
  participant,
  name: "Seat",
  role: "participant",
  capabilities: ["publishAudio"],
  generation: 1,
  connection,
  created_at: iso(START),
  joined_at: iso(START),
  left_at: iso(END),
  account: null,
  identity: null,
  metadata: null,
});
/** @type {import("./world.mjs").DbEpisode} */
const DB = /** @type {any} */ ({
  episode: { id: EPISODE, tenant: TENANT, space: "0e200000-0000-4000-8000-000000000003", created_at: iso(START), started_at: iso(START), ended_at: iso(END), end_reason: "ended_by_participant" },
  tenant: { id: TENANT, name: "Synthetic" },
  seats: [seat(SEAT, null), seat(OTHER, "mc-other")],
});
let next = 0;
const line = (/** @type {string} */ service, /** @type {string} */ event, /** @type {Record<string, unknown>} */ fields) => ({
  _time: iso(START + ++next * 1000),
  _rowId: `row-${next}`,
  service: { name: service },
  attributes: { event, tenant_id: TENANT, episode_id: EPISODE, generation: 1, ...fields },
});
const registered = (/** @type {string} */ participant, /** @type {string} */ connection) => line("chalk-sfu", "sfu.session.registered", { participant_id: participant, connection_id: connection, session_kind: "participant" });
const held = (/** @type {string} */ connection) => line("chalk-sfu", "sfu.publication.held", { participant_id: SEAT, connection_id: connection, source: "microphone", media_kind: "audio", held: false, unmute_seq: 1 });

/** @param {readonly object[]} rows */
function seatOf(rows) {
  const { world } = liveWorld({ db: DB, ledger: /** @type {any} */ ({ unavailable: "not read in this test" }), rows, asof_ms: END + 60_000 });
  const declaration = /** @type {import("../proof/profile.mjs").EpisodeDeclaration} */ (world.declarations[0]);
  return { seat: declaration.seats.find((one) => one.participant === SEAT) };
}

test("a seat's replaced media connections are its own when the SFU registered them under the seat, so their lines bind", () => {
  const { seat: first } = seatOf([registered(SEAT, "mc-1"), held("mc-1"), registered(SEAT, "mc-2"), held("mc-2")]);
  assert.deepEqual(first?.connections, ["mc-1", "mc-2"], "Postgres cleared the connection when the seat left");
});

test("only the SFU's registration for this seat adds a connection: another seat's, or a line that only names it, does not", () => {
  const { seat: only } = seatOf([registered(OTHER, "mc-x"), line("chalk-api", "sfu.session.registered", { participant_id: SEAT, connection_id: "mc-api" }), held("mc-stray")]);
  assert.deepEqual(only?.connections, []);
});
