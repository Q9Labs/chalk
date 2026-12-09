// @ts-check
// join.sync_unreachable over rows shaped like a production Episode of 8 Dec: a guest's two rejoins each dialled Sync 11 times, every
// socket closed 1006 before Sync startup completed, the ICE path to the SFU answered meanwhile, and the client showed join_failed. Before this
// check the join_failed screens were UNEXPLAINED. Every id here is made up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATALOGUE } from "./catalogue.mjs";
import { judgeFixture, ruleResult } from "./rows.mjs";

const CODE = "join.sync_unreachable";
const TENANT = "0d000000-0000-4000-8000-000000000001";
const EPISODE = "0d000000-0000-4000-8000-000000000002";
const FIRST = "0d000000-0000-4000-8000-0000000000a1";
const SECOND = "0d000000-0000-4000-8000-0000000000a2";
const START = Date.parse("2026-12-08T07:29:00Z");
const END = Date.parse("2026-12-08T08:40:00Z");
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();

/** @param {string} participant @param {number} from @param {number} to */
const seat = (participant, from, to) => ({ participant, name: "Guest", role: "participant", can_publish: true, generations: [1], connections: [], window: { from_ms: from, to_ms: to }, person: { kind: "guest", device: null, name: "Guest" } });
/** @type {import("./profile.mjs").EpisodeDeclaration} */
const declaration = {
  kind: "episode",
  id: EPISODE,
  tenant: TENANT,
  features: ["media"],
  window: { from_ms: START, to_ms: END },
  seats: [seat(FIRST, Date.parse("2026-12-08T08:13:36Z"), Date.parse("2026-12-08T08:14:07Z")), seat(SECOND, Date.parse("2026-12-08T08:16:16Z"), Date.parse("2026-12-08T08:16:46Z"))],
};

let next = 0;
const id = () => `0d000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;
/** Each seat's page load: one telemetry source. */
const LOAD = { [FIRST]: "0d000000-0000-4000-8000-0000000005a1", [SECOND]: "0d000000-0000-4000-8000-0000000005a2" };
const base = (/** @type {string} */ participant, source = LOAD[participant]) => ({ tenant_id: TENANT, episode_id: EPISODE, participant_id: participant, event_id: id(), source_id: source });
/** The kernel row of the end screen the client chose. @param {string} participant @param {number} at @param {string} end_reason */
const screen = (participant, at, end_reason) => ({ ...base(participant), kind: "fact", name: "client.call_ended", client_session_id: id(), end_reason, est_server_ms: at, clock_err_ms: 40, generation: 1, seq: 50 });
/** An SDK diagnostic row, named by the world's hash lookup and placed by its receipt. @param {string} participant @param {string} type @param {number} received @param {number} elapsed @param {Record<string, unknown>} fields */
const diagnostic = (participant, type, received, elapsed, fields) => ({ ...base(participant), event: "sdk.telemetry", type, received_at: iso(received), elapsed_ms: elapsed, ...fields });
/** @param {string} participant @param {number} failedAt */
/**
 * Ten Sync sockets, each closed 1006. As in production, the first also errored: the SDK reports a socket that errors and then closes
 * twice, first with no close code, then with it, in the same instant.
 * @param {string} participant @param {number} failedAt
 */
const dials = (participant, failedAt) => [
  diagnostic(participant, "sync_connect_failed", failedAt - 10 * 2_500, 3_600, { code: "sync_start_failed", seq: 16, duration_ms: 36 }),
  ...Array.from({ length: 10 }, (_, n) => diagnostic(participant, "sync_connect_failed", failedAt - (10 - n) * 2_500, 3_600 + n * 2_700, { code: "sync_start_failed", close_code: "1006", seq: 18 + 2 * n, duration_ms: 36 * (n + 1) })),
];
/** @param {string} participant @param {number} failedAt */
const stats = (participant, failedAt) => [20_000, 10_000].map((before, n) => diagnostic(participant, "call_stats", failedAt - before, 14_600 + n * 10_000, { rtt_ms: 84, seq: 42 + 7 * n }));

const firstFailed = Date.parse("2026-12-08T08:14:08Z");
const secondFailed = Date.parse("2026-12-08T08:16:47Z");
/** The code the client gave up with. @param {string} participant @param {number} failedAt @param {string} code */
const gaveUp = (participant, failedAt, code = "sync_start_failed") => diagnostic(participant, "connection_failed", failedAt - 500, 33_000, { code, seq: 48 });
const incident = [
  ...[FIRST, SECOND].flatMap((participant) => {
    const failedAt = participant === FIRST ? firstFailed : secondFailed;
    return [...dials(participant, failedAt), ...stats(participant, failedAt), gaveUp(participant, failedAt), screen(participant, failedAt, "join_failed")];
  }),
];

/** @param {readonly Record<string, unknown>[]} rows */
function judged(rows) {
  const { verdict, dropped } = judgeFixture({ description: CODE, asof_ms: END + 600_000, declaration, rows: [...rows] }, CATALOGUE, CODE);
  assert.deepEqual(dropped, []);
  return verdict;
}

describe("join.sync_unreachable", () => {
  it("explains each join_failed screen that followed Sync sockets failing before Sync startup completed, so neither is UNEXPLAINED", () => {
    const verdict = judged(incident);
    assert.deepEqual(ruleResult(verdict, CODE), { findings: 2, checked: 2, eligible: 2 });
    assert.equal(verdict.findings.filter((f) => f.backstop === "UNEXPLAINED").length, 0, verdict.findings.map((f) => f.backstop ?? f.code).join(","));
    const finding = verdict.findings.find((f) => f.code === CODE);
    assert.match(finding?.observed ?? "", /^10 Sync sockets failed before Sync startup completed \(close 1006 x10\), then the client gave up with sync_start_failed and showed join_failed$/u);
    assert.match(JSON.stringify(finding), /the ICE path to the SFU answered meanwhile \(round trip 84 ms\)/u);
  });

  it("leaves a join_failed with no failed Sync dial unknown, and passes a seat that never showed join_failed", () => {
    const noDials = judged(incident.filter((row) => !(row.participant_id === SECOND && row.type === "sync_connect_failed")));
    assert.deepEqual(ruleResult(noDials, CODE), { findings: 1, checked: 1, eligible: 2 });
    const left = judged([...incident.filter((row) => row.participant_id !== SECOND), screen(SECOND, secondFailed, "left")]);
    assert.deepEqual(ruleResult(left, CODE), { findings: 1, checked: 2, eligible: 2 });
  });

  it("blames Sync only when the client's failure code does: a media failure after a failed dial passes, and no code is unknown", () => {
    const media = judged(incident.map((row) => (row.participant_id === SECOND && row.type === "connection_failed" ? { ...row, code: "media_start_failed" } : row)));
    assert.deepEqual(ruleResult(media, CODE), { findings: 1, checked: 2, eligible: 2 }, "Sync and media start together; a dial can fail and the join still fail on media");
    const noCode = judged(incident.filter((row) => !(row.participant_id === SECOND && row.type === "connection_failed")));
    assert.deepEqual(ruleResult(noCode, CODE), { findings: 1, checked: 1, eligible: 2 });
  });

  it("orders a page load's reports by its own seq, so diagnostics uploaded long after the screen still explain it", () => {
    const late = (/** @type {Record<string, unknown>} */ row) => (row.participant_id === SECOND && row.event === "sdk.telemetry" ? { ...row, received_at: iso(secondFailed + 180_000) } : row);
    const verdict = judged(incident.map(late));
    assert.deepEqual(ruleResult(verdict, CODE), { findings: 2, checked: 2, eligible: 2 }, "the outbox held them offline for three minutes");
  });

  it("leaves the screen unknown when the page load's reports carry no seq to order them against it", () => {
    const unordered = judged(incident.map((row) => (row.participant_id === SECOND && row.event === "sdk.telemetry" ? { ...row, seq: undefined } : row)));
    assert.deepEqual(ruleResult(unordered, CODE), { findings: 1, checked: 1, eligible: 2 }, "a received report's window spans the Episode, so it cannot say it came before the screen");
  });

  it("counts a socket that errored and then closed once, and separate sockets separately", () => {
    const sockets = (/** @type {Record<string, unknown>[]} */ extra) => {
      const rows = incident.filter((row) => !(row.participant_id === SECOND && row.type === "sync_connect_failed"));
      const verdict = judged([...rows, ...extra]);
      return verdict.findings.find((f) => f.code === CODE && f.subject.includes(SECOND))?.observed ?? "";
    };
    const dial = (/** @type {number} */ seq, /** @type {number} */ elapsed, /** @type {Record<string, unknown>} */ fields) => diagnostic(SECOND, "sync_connect_failed", secondFailed - 5_000, elapsed, { code: "sync_start_failed", seq, ...fields });
    assert.match(sockets([dial(16, 3_600, {}), dial(18, 3_600, { close_code: "1006" })]), /^1 Sync socket failed .*\(close 1006 x1\)/u, "error then close in the same instant is one socket");
    assert.match(sockets([dial(16, 3_600, {}), dial(18, 9_000, { close_code: "1006" })]), /^2 Sync sockets failed .*\(close none x1, close 1006 x1\)/u, "an error with no close, then a later socket's close");
    assert.match(sockets([dial(16, 3_600, { attempt: 3 }), dial(18, 3_600, { attempt: 4, close_code: "1006" })]), /^2 Sync sockets failed/u, "different attempts are different sockets");
    assert.match(sockets([dial(16, 3_600, { attempt: 3 }), dial(18, 3_610, { attempt: 3, close_code: "1006" })]), /^1 Sync socket failed/u);
    assert.match(sockets([dial(16, 3_600, {}), dial(18, 3_700, { close_code: "1006" })]), /^2 Sync sockets failed/u, "a timed-out socket, then the next socket's fast close 100 ms later");
  });

  it("reads dials and stats only from the page load that showed the screen: a reload is another client", () => {
    const otherLoad = (/** @type {Record<string, unknown>} */ row) => ({ ...row, source_id: "0d000000-0000-4000-8000-0000000005b9" });
    const reloaded = judged(incident.map((row) => (row.participant_id === SECOND && row.type !== undefined ? otherLoad(row) : row)));
    assert.deepEqual(ruleResult(reloaded, CODE), { findings: 1, checked: 1, eligible: 2 }, "the second screen's own page load dialled nothing");
    const statsElsewhere = judged(incident.map((row) => (row.participant_id === SECOND && row.type === "call_stats" ? otherLoad(row) : row)));
    const second = statsElsewhere.findings.filter((f) => f.code === CODE).find((f) => f.subject.includes(SECOND));
    assert.doesNotMatch(JSON.stringify(second), /ICE path/u, "an earlier page load's media path says nothing about this one");
  });
});
