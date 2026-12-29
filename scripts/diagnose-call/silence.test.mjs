// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { silenceFindings } from "./silence.mjs";
import { normalizeRow } from "./rows.mjs";

const T0 = Date.parse("2026-12-01T10:00:00Z");
let rows = 0;
/** @param {number} second @param {string} service @param {Record<string, unknown>} attributes */
const row = (second, service, attributes) => normalizeRow({ _time: new Date(T0 + second * 1000).toISOString(), _rowId: `r${(rows += 1)}`, service: { name: service }, attributes: { episode_id: "e1", participant_id_hash: "p1", ...attributes } });
const gap = (/** @type {number} */ second, fields = {}) => row(second, "chalk-api", { event: "sdk.telemetry", type: "sync_heartbeat_gap", source_id: "s1", elapsed_ms: second * 1000, duration_ms: 40_000, heartbeat_gap_ms: 39_400, ...fields });
const closed = (/** @type {number} */ second, /** @type {number} */ age, /** @type {number} */ heard) => row(second, "chalk-sync", { event: "sync.websocket.closed", protocol: "1", socket_age_ms: age * 1000, heartbeat_gap_ms: heard });
const textOf = (/** @type {any[]} */ all) => silenceFindings({ rows: all }, [])[0];

test("the close of the socket that replaced a silent one does not speak for the silence", () => {
  const found = textOf([gap(200), closed(225, 15, 300)]);
  assert.match(found.experience, /for 39 s; the rows do not say how it ended$/u);
  assert.match(found.cause, /do not say which way/u);
  assert.match(textOf([gap(200), closed(220, 190, 300)]).experience, /for 59 s; the app replaced it$/u);
});

test("a silence reads as late answers only when the client says they came", () => {
  assert.match(textOf([gap(200)]).experience, /the rows do not say how it ended$/u);
  assert.match(textOf([gap(200, { outcome: "succeeded" })]).experience, /the answers came late$/u);
  assert.match(textOf([gap(200), gap(400, { outcome: "succeeded" }), gap(600, { outcome: "failed" })]).experience, /the app replaced it once, the answers came late once, the rows do not say how it ended once$/u);
});
