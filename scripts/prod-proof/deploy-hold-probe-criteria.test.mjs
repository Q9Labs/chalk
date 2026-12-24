import assert from "node:assert/strict";
import { test } from "node:test";
import { chatLoss, concealedMs, handovers, joinLoss, longestSoundGapMs, lossFailures, mediaLoss, originLoss, stalls, strokeLoss, syncLoss } from "./deploy-hold-probe-criteria.mjs";

const people = ["a", "b"];
const gap = (from, to) => (t) => t >= from && t < to;

/** One guest's samples, ten a second: `away` says when Sync was gone, `silent` when nothing arrived from the other guest, `late` when it came too late to be played. */
const watched = (other, { seconds = 60, away = () => false, silent = () => false, late = () => false, roster = () => people } = {}) => {
  let packets = 0;
  let madeUp = 0;
  let played = 0;
  return Array.from({ length: seconds * 10 }, (_, i) => {
    const t = i * 100;
    if (!silent(t)) packets += 5;
    if (silent(t) || late(t)) madeUp += 4_800;
    else played += 4_800;
    const counters = [packets, madeUp, played, t];
    return {
      t,
      status: away(t) ? "reconnecting" : "live",
      syncHealth: "healthy",
      people: roster(t),
      remotes: [
        { participantId: other, source: "microphone", counters },
        { participantId: other, source: "camera", counters: [packets, packets] },
      ],
    };
  });
};
const call = (first = {}, second = {}) => ({ participants: people, guests: [{ samples: watched("b", first) }, { samples: watched("a", second) }] });

test("a counter that stands still is a stall, also when it never moves again", () => {
  assert.deepEqual(
    stalls(
      [
        [0, 1],
        [100, 2],
        [200, 2],
        [300, 2],
        [400, 3],
        [500, 3],
      ],
      200,
    ),
    [{ fromMs: 100, ms: 300 }],
  );
  assert.deepEqual(
    stalls(
      [
        [0, 1],
        [100, 1],
        [200, 1],
      ],
      100,
    ),
    [{ fromMs: 0, ms: 200 }],
  );
});

test("made up sound is counted across a replaced connection, whose counter starts again", () => {
  assert.equal(
    concealedMs([
      [0, [1, 48_000]],
      [100, [2, 96_000]],
      [200, null],
      [300, [1, 0]],
      [400, [2, 24_000]],
    ]),
    1500,
  );
});

test("media that stops for one guest shows for that guest only", () => {
  const [first, second] = mediaLoss(call({ silent: gap(10_000, 13_000) }));
  assert.equal(first.soundStoppedMs, 3_000);
  assert.equal(first.pictureStoppedMs, 3_100);
  assert.equal(second.soundStoppedMs, 0);
});

test("sound that comes too late to be played is lost, although its packets arrive", () => {
  const [first, second] = mediaLoss(call({ late: gap(10_000, 11_000) }));
  assert.equal(first.soundStoppedMs, 1_000);
  assert.equal(first.pictureStoppedMs, 100);
  assert.equal(second.soundStoppedMs, 0);
});

// [packets, made up, played, time of the report], as Chromium reported them.
const read = (rows) => rows.map((row) => [row[3], row]);

test("a second of silence is a second, although the made up samples drift", () => {
  // Every frame was dropped for 1000 ms while the packets kept arriving.
  const outage = [
    [0, 0, 0, 0],
    [5, 436, 3_840, 107],
    [11, 5_668, 3_840, 211],
    [15, 10_028, 3_840, 312],
    [20, 14_824, 3_840, 413],
    [26, 19_620, 3_840, 519],
    [30, 24_462, 3_840, 620],
    [35, 28_782, 3_840, 721],
    [40, 34_062, 3_840, 822],
    [45, 38_862, 3_840, 926],
    [50, 43_662, 3_840, 1_028],
    [56, 48_112, 4_800, 1_129],
    [60, 48_112, 10_560, 1_230],
    [66, 48_112, 15_360, 1_331],
  ];
  assert.equal(longestSoundGapMs(read(outage)), 1_002);
});

/** Samples every `step` ms of a call whose sound is missing in the given [from, to] stretches. */
const missing = (stretches, { step = 100, stale = () => 0 } = {}) =>
  Array.from({ length: Math.floor(4_000 / step) }, (_, i) => {
    const at = i * step - stale(i);
    const lost = stretches.reduce((sum, [from, to]) => sum + Math.max(0, Math.min(at, to) - from), 0);
    return [i * step, [i * 5, 0, 48 * (at - lost), at]];
  });

test("a gap is as long as the sound that is missing, not as the samples around it", () => {
  for (const ms of [250, 900, 999, 1_000])
    for (const from of [1_000, 1_030, 1_099]) {
      const measured = longestSoundGapMs(missing([[from, from + ms]]));
      assert.ok(measured <= ms && measured >= ms - 30, `${ms} ms from ${from} measured as ${measured}`);
    }
  assert.equal(longestSoundGapMs(missing([[3_000, 9_999]])), 900);
  assert.equal(longestSoundGapMs(missing([])), 0);
});

test("a report that is up to 50 ms old changes nothing", () => {
  const stale = (i) => (i % 5 === 4 ? 48 : 0);
  assert.equal(longestSoundGapMs(missing([[1_030, 2_029]], { stale })), 999);
});

test("a syllable between two holes does not split them and counts none of them twice, a second of sound does", () => {
  const holes = (backMs) =>
    missing(
      [
        [1_000, 1_090],
        [1_090 + backMs, 2_060 + backMs],
      ],
      { step: 110 },
    );
  assert.equal(longestSoundGapMs(holes(20)), 1_060);
  assert.equal(longestSoundGapMs(holes(1_000)), 970);
});

test("a replaced connection is heard from its first played samples, and nothing was heard without one", () => {
  const before = missing([]).slice(0, 10);
  const after = [
    [1_000, null],
    [1_100, [1, 4_800, 0, 1_100]],
    [1_200, [6, 4_800, 4_800, 1_200]],
    [1_300, [11, 4_800, 9_600, 1_300]],
  ];
  assert.equal(longestSoundGapMs([...before, ...after]), 200);
});

test("Sync gaps carry when each began, and a seat that vanishes shows", () => {
  const [first, second] = syncLoss(call({ away: gap(10_000, 11_000) }, { roster: (t) => (t === 5_000 ? ["b"] : people) }));
  assert.deepEqual(first.gaps, [{ fromMs: 10_000, ms: 1_000 }]);
  assert.equal(second.longestMs, 0);
  assert.equal(second.fewestPeople, 1);
});

test("a gap that lasts to the end of the hold counts", () => {
  assert.equal(syncLoss(call({ away: (t) => t >= 50_000 }))[0].longestMs, 9_900);
});

test("two moves of the same people are two handovers, with the rest between them", () => {
  const twice = (late) => ({ away: (t) => gap(10_000 + late, 11_000 + late)(t) || gap(30_000 + late, 32_000 + late)(t) });
  const [first, second, ...more] = handovers([call(twice(0), twice(500)), call(twice(1_000), {})]);
  assert.deepEqual(more, []);
  assert.deepEqual({ ...first }, { startMs: 10_000, tookMs: 2_000, people: 3, gaps: 3, p50Ms: 1_000, p95Ms: 1_000, worstMs: 1_000, closestMs: null });
  assert.equal(second.worstMs, 2_000);
  assert.equal(second.closestMs, 19_000);
});

test("someone who drops again before the handover is over was moved twice", () => {
  const [only, ...more] = handovers([call({ away: (t) => gap(10_000, 11_000)(t) || gap(13_000, 14_000)(t) })]);
  assert.deepEqual(more, []);
  assert.equal(only.people, 1);
  assert.equal(only.gaps, 2);
  assert.equal(only.closestMs, 2_000);
});

test("a stroke or a message that never arrives is lost, one still on its way at the end is not", () => {
  const sent = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, sentAt: i * 1_000, error: i === 2 ? "refused" : null }));
  const seen = Object.fromEntries(sent.filter(({ id }) => id !== "s2" && id !== "s9").map(({ id, sentAt }) => [id, sentAt + (id === "s4" ? 1_700 : 40)]));
  const expected = [{ guest: 2, sent: 6, refused: 1, lost: 1, slowestMs: 1_700 }];
  assert.deepEqual(strokeLoss({ guests: [{}, { arrived: seen }], strokes: sent }), expected);
  assert.deepEqual(chatLoss({ guests: [{}, { read: seen }], messages: sent }), expected);
});

test("a failed join is counted and does not hide in the times", () => {
  assert.deepEqual(
    joinLoss({
      joins: [
        { ms: 900, error: null },
        { ms: 30_000, error: "HTTP 503" },
        { ms: 1_100, error: null },
      ],
    }),
    { tried: 3, failed: 1, slowestMs: 1_100, usualMs: 1_100, errors: ["HTTP 503"] },
  );
});

test("an origin is down from its first refusal to its next answer", () => {
  const answers = {
    api: [
      { t: 0, ms: 20, status: 200 },
      { t: 250, ms: 5, status: 503 },
      { t: 500, ms: 5, status: 0 },
      { t: 750, ms: 400, status: 200 },
    ],
  };
  assert.deepEqual(originLoss({ answers }).api, { asked: 4, refused: 2, downMs: 500, slowestMs: 400, statuses: [503, 0] });
});

test("a release may cost no join, no seat, no board change, no message and no second of sound", () => {
  const joins = { tried: 9, failed: 0, slowestMs: 900, usualMs: 800, errors: [] };
  const people = [1, 2].map((guest) => ({ guest, fewestPeople: 2 }));
  const kept = { media: [{ guest: 1, from: 2, soundStoppedMs: 999 }], sync: people, strokes: [{ guest: 2, lost: 0 }], chat: [{ guest: 2, lost: 0 }] };
  assert.deepEqual(lossFailures({ calls: [kept], joins }), []);
  const lost = { media: [{ guest: 1, from: 2, soundStoppedMs: 1_000 }], sync: [people[0], { guest: 2, fewestPeople: 1 }], strokes: [{ guest: 2, lost: 3 }], chat: [{ guest: 2, lost: 1 }] };
  assert.deepEqual(lossFailures({ calls: [kept, lost], joins: { ...joins, failed: 1, errors: ["HTTP 503"] } }), [
    "1 of 9 joins failed (HTTP 503)",
    "call 2: guest 1 did not hear guest 2 for 1000 ms",
    "call 2: guest 2 saw only 1 of 2 people",
    "call 2: guest 2 never got 3 board changes",
    "call 2: guest 2 never got 1 chat messages",
  ]);
  assert.deepEqual(lossFailures({ calls: [], joins: { ...joins, tried: 0 } }), ["nobody tried to join"]);
});
