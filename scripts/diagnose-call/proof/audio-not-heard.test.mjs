// @ts-check
// audio.not_heard reads only the SFU's own log lines, as Axiom returns them. A stalled microphone is broken; an unmute with packets
// but no voiced one is unknown, because a silent speaker, DTX and a dead microphone look the same at ingress. Every id is made up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unwrapRow } from "../live/world.mjs";
import { CATALOGUE } from "./catalogue.mjs";
import { completeWatermarks, judgeFixture, ruleResult } from "./rows.mjs";

const CODE = "audio.not_heard";
const TENANT = "0a000000-0000-4000-8000-000000000001";
const EPISODE = "0a000000-0000-4000-8000-000000000002";
const SEAT = "0a000000-0000-4000-8000-0000000000a1";
const START = Date.parse("2026-12-01T10:00:00Z");
const END = START + 10 * 60_000;
const ONLY = CATALOGUE.filter((def) => def.code === CODE);

/** @type {import("./profile.mjs").EpisodeDeclaration} */
const declaration = {
  kind: "episode",
  id: EPISODE,
  tenant: TENANT,
  features: ["media"],
  window: { from_ms: START, to_ms: END },
  seats: [{ participant: SEAT, name: "Seat 1", role: "participant", can_publish: true, generations: [1], connections: [], window: { from_ms: START, to_ms: END }, person: { kind: "guest", device: null, name: "Seat 1" } }],
};

let next = 0;
/** One SFU log line as Axiom returns it: no event_id and no est_server_ms. @param {number} second @param {string} event @param {Record<string, unknown>} fields */
const line = (second, event, fields) =>
  unwrapRow({ _time: new Date(START + second * 1000).toISOString(), _rowId: `row-${++next}`, service: { name: "chalk-sfu" }, attributes: { event, tenant_id: TENANT, episode_id: EPISODE, participant_id: SEAT, generation: 1, connection_id: "mc-1", source: "microphone", ...fields } });
/** @param {number} second @param {boolean} held @param {number} seq */
const heldLine = (second, held, seq) => line(second, "sfu.publication.held", { media_kind: "audio", held, unmute_seq: seq });
/** @param {number} second @param {number} seq */
const voicedLine = (second, seq) => line(second, "sfu.unmute.first_voiced", { unmute_seq: seq, since_unmute_ms: 300 });
/** @param {number} second @param {number} packets */
const ingressLine = (second, packets) => line(second, "sfu.media.ingress", { media_kind: "audio", mid: "0", packets, bytes: packets * 80, held: false, final: false });

/** @param {readonly Record<string, unknown>[]} rows @param {{ sfuRead?: boolean }} [options] */
function judged(rows, { sfuRead = true } = {}) {
  const asof_ms = END + 60_000;
  const watermarks = completeWatermarks(declaration, ONLY, asof_ms).map((w) => (sfuRead ? w : { ...w, complete_to_ms: null }));
  const { verdict, dropped } = judgeFixture({ description: CODE, asof_ms, declaration, rows: [...rows], watermarks }, CATALOGUE, CODE);
  assert.deepEqual(dropped, []);
  return { verdict, result: ruleResult(verdict, CODE), check: verdict.findings.find((f) => f.code === CODE) };
}

describe("audio.not_heard from the SFU's log lines", () => {
  it("passes an unmute the node saw a voiced packet for", () => {
    const { result } = judged([heldLine(60, false, 1), voicedLine(61, 1), ingressLine(70, 500), ingressLine(80, 1000), heldLine(120, true, 1)]);
    assert.deepEqual(result, { findings: 0, checked: 1, eligible: 1 });
  });

  it("finds a microphone whose packets stopped while it was unmuted, and names no cause", () => {
    const rows = [heldLine(60, false, 1), ingressLine(70, 500), ingressLine(80, 500), ingressLine(170, 500), heldLine(180, true, 1)];
    const { check } = judged(rows);
    assert.equal(check?.outcome, "broken");
    assert.equal(check?.hop, "sfu_ingress");
    assert.equal(check?.hypothesis, null);
    assert.deepEqual(check?.proof.observations.map((o) => o.id).sort(), [rows[0], rows[1], rows[3], rows[4]].map((row) => String(row._rowId)).sort(), "the unmute, the two equal snapshots furthest apart, and the mute");
  });

  it("leaves an unmute with packets but no voiced one unknown, since silence, DTX and a dead microphone look the same", () => {
    const { result, verdict } = judged([heldLine(60, false, 1), ingressLine(70, 40), ingressLine(80, 65), ingressLine(170, 290), heldLine(180, true, 1)]);
    assert.deepEqual(result, { findings: 0, checked: 0, eligible: 1 });
    assert.notEqual(verdict.outcome, "healthy");
  });

  it("does not call a stall broken when the node's mute lines may be incomplete, because an unread mute could explain it", () => {
    const { result } = judged([heldLine(60, false, 1), ingressLine(70, 500), ingressLine(170, 500)], { sfuRead: false });
    assert.equal(result.findings, 0);
  });

  it("never pairs snapshots across a mute, so a muted stretch is not a stall", () => {
    const { result } = judged([heldLine(60, false, 1), ingressLine(70, 500), heldLine(80, true, 1), heldLine(150, false, 2), voicedLine(151, 2), ingressLine(160, 500), heldLine(170, true, 2)]);
    assert.equal(result.findings, 0);
  });

  it("does not judge an unmute shorter than 5 s", () => {
    const { result } = judged([heldLine(60, false, 1), ingressLine(61, 10), ingressLine(63, 10), heldLine(64, true, 1)]);
    assert.equal(result.findings, 0);
  });
});
