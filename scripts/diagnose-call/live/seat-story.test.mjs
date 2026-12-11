// @ts-check
// A seat whose browser reloaded and resumed it: two client sessions, each with its own clock. Every id and name is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRow, participantHash } from "../rows.mjs";
import { seatTelemetry } from "../seat-telemetry.mjs";
import { seatStories } from "./seat-story.mjs";

const iso = (/** @type {string} */ clock) => `2026-12-07T${clock}Z`;
const seat = (/** @type {string} */ tail, /** @type {Record<string, unknown>} */ extra) => ({ participant: `5f000000-0000-4000-8000-${tail.padStart(12, "0")}`, name: "Guest", role: "participant", metadata: null, identity: null, account: null, left_reason: null, ...extra });
const finding = (/** @type {string} */ level, /** @type {string} */ code, /** @type {string} */ who, /** @type {number} */ at_ms, /** @type {string} */ detail) => ({ level, code, who, at_ms, detail });
/** One page load's media sums, as mediaApl gives them. @param {string} source @param {number} samples @param {number} flowing @param {number} answered @param {number | null} rtt */
const load = (source, samples, flowing, answered, rtt) => ({ source, samples, flowing, answered, rtt });

test("a reloaded seat compares each client's elapsed times only with its own clock", () => {
  const first = seat("a1", { created_at: iso("14:00:00"), joined_at: iso("14:00:01"), left_at: iso("14:05:00") });
  const resumed = seat("a2", { created_at: iso("14:05:02"), joined_at: iso("14:05:03"), left_at: iso("14:20:00") });
  // Page load A went live 1 s in; the reload, page load B, hit a media 503 2 s in and never went live. B left 9 s in, A's page went hidden 3 s in.
  const row = { participant: participantHash(resumed.participant), live_at: iso("14:05:03"), leaving_at: iso("14:20:00"), lives: ["src-a:1000"], media_http: ["src-b:2000:503"], hiddens: ["src-a:3000"], leavings: ["src-b:9000"] };
  const [, story] = seatStories(/** @type {any} */ ([first, resumed]), /** @type {any} */ ([row]), /** @type {any} */ (finding));
  assert.match(story.detail, /after media HTTP 503/u, "B's 503 came before B went live (it never did), whatever A's clock said");
  assert.doesNotMatch(story.detail, /after its page went hidden/u, "A's hidden and B's leaving are on two clocks, so there is no gap to give");
  const same = { ...row, media_http: ["src-a:500:503", "src-a:4000:502"], hiddens: ["src-b:6000"] };
  const [, one] = seatStories(/** @type {any} */ ([first, resumed]), /** @type {any} */ ([same]), /** @type {any} */ (finding));
  assert.match(one.detail, /after media HTTP 503\b/u, "A's 503 came before A went live");
  assert.doesNotMatch(one.detail, /502/u, "the 502 came after A went live");
  assert.match(one.detail, /3 s after its page went hidden/u, "B's own hidden and leaving give the gap");
});

test("a seat that hid its page more often than the query keeps gives no hidden-to-leaving gap, since the last hide may be missing", () => {
  const first = seat("c1", { created_at: iso("14:00:00"), joined_at: iso("14:00:01"), left_at: iso("14:30:00") });
  const second = seat("c2", { created_at: iso("14:30:02"), joined_at: iso("14:30:03"), left_at: iso("15:00:00") });
  const row = { participant: participantHash(second.participant), live_at: iso("14:30:03"), leaving_at: iso("15:00:00"), lives: ["s:1000"], leavings: ["s:1800000"], hiddens: ["s:5000", "s:9000"], hidden_count: 25 };
  const [, story] = seatStories(/** @type {any} */ ([first, second]), /** @type {any} */ ([row]), /** @type {any} */ (finding));
  assert.doesNotMatch(story.detail, /after its page went hidden/u, "23 hides are not in the list, and the last one before leaving may be among them");
  const [, all] = seatStories(/** @type {any} */ ([first, second]), /** @type {any} */ ([{ ...row, hidden_count: 2 }]), /** @type {any} */ (finding));
  assert.match(all.detail, /1791 s after its page went hidden/u);
});

test("a failed join says where its Sync dials went, the network the browser saw, and that its media still reached the SFU", () => {
  const first = seat("d1", { created_at: iso("08:00:00"), joined_at: iso("08:00:01"), left_at: iso("08:13:20") });
  const failed = seat("d2", { created_at: iso("08:13:36"), joined_at: null, left_at: iso("08:14:07") });
  const row = {
    participant: participantHash(failed.participant),
    stats: 3,
    media_loads: [load("b", 3, 2, 3, 84.2)],
    failed_sources: ["b"],
    failed_at: iso("08:14:08"),
    failed_codes: ["sync_start_failed"],
    connect_failed: 11,
    join_closes: ["1006"],
    sync_hosts: ["sync.example.test"],
    offline_dials: 2,
    networks: ["wifi/4g", "absent/absent"],
  };
  const [, story] = seatStories(/** @type {any} */ ([first, failed]), /** @type {any} */ ([row]), /** @type {any} */ (finding));
  assert.match(
    story.detail,
    /after 11 failed Sync connects, close 1006 x1 \(.*\); dialled sync\.example\.test; 2 while the browser said it was offline; on wifi\/4g,absent\/absent; its media flowed with the SFU \(2 stats samples with media bytes, round trip 84 ms\), so the browser's network reached the SFU/u,
  );
  const [, quiet] = seatStories(/** @type {any} */ ([first, failed]), /** @type {any} */ ([{ ...row, stats: 0, media_loads: [], sync_hosts: [], offline_dials: 0, networks: [] }]), /** @type {any} */ (finding));
  assert.doesNotMatch(quiet.detail, /dialled|offline|media flowed|path to the SFU/u, "an older SDK reports none of it, and a seat with no media samples proves no network path");
});

test("a failed join claims a working path to the SFU only from stats that prove one", () => {
  const first = seat("e1", { created_at: iso("08:00:00"), joined_at: iso("08:00:01"), left_at: iso("08:13:20") });
  const failed = seat("e2", { created_at: iso("08:13:36"), joined_at: null, left_at: iso("08:14:07") });
  const base = { participant: participantHash(failed.participant), failed_at: iso("08:14:08"), failed_codes: ["sync_start_failed"], connect_failed: 11, failed_sources: ["b"] };
  const tell = (/** @type {Record<string, unknown>} */ extra) => seatStories(/** @type {any} */ ([first, failed]), /** @type {any} */ ([{ ...base, ...extra }]), /** @type {any} */ (finding))[1].detail;
  assert.match(tell({ stats: 3, media_loads: [load("b", 3, 0, 2, 84)] }), /its ICE path to the SFU answered \(round trip 84 ms\) though no media bytes flowed, so the browser's network reached the SFU/u, "a round trip on the selected candidate pair is a STUN answer");
  const statsOnly = tell({ stats: 3, media_loads: [load("b", 3, 0, 0, null)] });
  assert.match(statsOnly, /its media stats show no answered path to the SFU/u, "stats can be sampled while ICE is still checking");
  assert.doesNotMatch(statsOnly, /so the browser's network reached the SFU/u);
});

test("a failed join after a reload uses only the media stats of its own page load", () => {
  const first = seat("f1", { created_at: iso("08:00:00"), joined_at: iso("08:00:01"), left_at: iso("08:13:20") });
  const failed = seat("f2", { created_at: iso("08:13:36"), joined_at: null, left_at: iso("08:14:07") });
  const base = { participant: participantHash(failed.participant), failed_at: iso("08:14:08"), failed_codes: ["sync_start_failed"], connect_failed: 11, failed_sources: ["b"] };
  const tell = (/** @type {Record<string, unknown>} */ extra) => seatStories(/** @type {any} */ ([first, failed]), /** @type {any} */ ([{ ...base, ...extra }]), /** @type {any} */ (finding))[1].detail;
  const reload = tell({ stats: 4, media_loads: [load("a", 3, 2, 3, 40), load("b", 1, 0, 0, null)] });
  assert.doesNotMatch(reload, /media flowed|path to the SFU answered|browser.s network reached/u, "page load a went live before the reload; its media says nothing about page load b");
  assert.match(reload, /its media stats show no answered path to the SFU \(1 sample\)/u);
  assert.match(tell({ stats: 3, media_loads: [load("a", 1, 1, 1, 40), load("b", 2, 1, 1, 84)] }), /its media flowed with the SFU \(1 stats sample with media bytes, round trip 84 ms\)/u);
});

test("a failed join's media evidence says what the media path did, and names no cause the failure code does not", () => {
  const first = seat("g1", { created_at: iso("08:00:00"), joined_at: iso("08:00:01"), left_at: iso("08:13:20") });
  const failed = seat("g2", { created_at: iso("08:13:36"), joined_at: null, left_at: iso("08:14:07") });
  const row = { participant: participantHash(failed.participant), failed_at: iso("08:14:08"), failed_codes: ["media_start_failed"], failed_sources: ["b"], stats: 2, media_loads: [load("b", 2, 0, 2, 84)] };
  const [, story] = seatStories(/** @type {any} */ ([first, failed]), /** @type {any} */ ([row]), /** @type {any} */ (finding));
  assert.match(story.detail, /with media_start_failed.*its ICE path to the SFU answered \(round trip 84 ms\) though no media bytes flowed, so the browser's network reached the SFU/u);
  assert.doesNotMatch(story.detail, /Sync socket failed/u, "Sync may have connected; media startup failed");
});

test("a long earlier page load cannot crowd a failed join's media out: the sums are per page load, with no cap", () => {
  const first = seat("h1", { created_at: iso("08:00:00"), joined_at: iso("08:00:01"), left_at: iso("08:35:00") });
  const failed = seat("h2", { created_at: iso("08:35:10"), joined_at: null, left_at: iso("08:35:40") });
  const stats = (/** @type {string} */ source, /** @type {number} */ count, /** @type {number} */ flowing, /** @type {number} */ rtt, participant = failed.participant) =>
    Array.from({ length: count }, (_, index) =>
      normalizeRow({
        _time: iso("08:35:30"),
        _rowId: `${participant}-${source}-${index}`,
        attributes: { event: "sdk.telemetry", type: "call_stats", participant_id_hash: participantHash(participant), source_id: source, seq: index, state: "joining", rtt_ms: rtt, send_bitrate_kbps: index < flowing ? 30 : 0 },
      }),
    );
  const joinFailed = normalizeRow({ _time: iso("08:35:41"), _rowId: "failed", attributes: { event: "sdk.telemetry", type: "connection_failed", state: "joining", code: "sync_start_failed", participant_id_hash: participantHash(failed.participant), source_id: "b", seq: 99 } });
  const telemetry = seatTelemetry([...stats("a", 210, 210, 40), ...stats("b", 2, 1, 84), ...stats("b", 5, 5, 9, first.participant), joinFailed]);
  const row = telemetry.find((one) => one.participant === participantHash(failed.participant));
  assert.deepEqual(row?.media_loads, [load("a", 210, 210, 210, 40), load("b", 2, 1, 2, 84)], "another seat's sums stay with that seat");
  const [, story] = seatStories(/** @type {any} */ ([first, failed]), /** @type {any} */ (telemetry), /** @type {any} */ (finding));
  assert.match(story.detail, /its media flowed with the SFU \(1 stats sample with media bytes, round trip 84 ms\)/u);
});
