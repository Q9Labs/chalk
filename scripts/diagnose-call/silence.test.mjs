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

test("a close after the answers came back does not say which way they were lost", () => {
  assert.match(textOf([gap(200, { outcome: "succeeded", duration_ms: 20_000 }), closed(210, 190, 300)]).cause, /do not say which way/u);
});

test("sound and video kept flowing only when the windows cover the silence", () => {
  const stats = (/** @type {number} */ second) => row(second, "chalk-api", { event: "sdk.telemetry", type: "call_stats", source_id: "s1", elapsed_ms: second * 1000, window_ms: 10_000, send_bitrate_kbps: 500, recv_bitrate_kbps: 500 });
  const seconds = [150, 160, 170, 180, 190, 200, 210];
  assert.match(textOf([gap(200), ...seconds.map(stats)]).experience, /while sound and video kept flowing/u);
  assert.doesNotMatch(textOf([gap(200), ...[150, 170, 210].map(stats)]).experience, /kept flowing/u);
});

test("a window without a bitrate is unknown, not stopped", () => {
  const stats = (/** @type {number} */ second, /** @type {Record<string, unknown>} */ rates) => row(second, "chalk-api", { event: "sdk.telemetry", type: "call_stats", source_id: "s1", elapsed_ms: second * 1000, window_ms: 10_000, ...rates });
  const during = (/** @type {Record<string, unknown>} */ rates) => textOf([gap(200), ...[150, 160, 170, 180, 200, 210].map((second) => stats(second, { send_bitrate_kbps: 0, recv_bitrate_kbps: 900 })), stats(190, rates)]);
  assert.doesNotMatch(during({}).cause, /stopped too/u);
  assert.doesNotMatch(during({ send_bitrate_kbps: 0 }).cause, /stopped too/u);
  assert.match(during({ send_bitrate_kbps: 0, recv_bitrate_kbps: 0 }).cause, /stopped too/u);
});
