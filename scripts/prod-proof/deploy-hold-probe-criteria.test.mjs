import assert from "node:assert/strict";
import { test } from "node:test";
import { chatLoss, concealedMs, handovers, joinLoss, longestSoundGapMs, lossFailures, mediaLoss, originLoss, stalls, strokeLoss, syncLoss } from "./deploy-hold-probe-criteria.mjs";

const people = ["a", "b"];
const gap = (from, to) => (t) => t >= from && t < to;

/** One guest's samples, ten a second: `away` says when Sync was gone, `silent` when nothing arrived from the other guest, `late` when it came too late to be played. */
const watched = (other, { seconds = 60, away = () => false, silent = () => false, late = () => false, roster = () => people } = {}) => {
  let packets = 0;
  let madeUp = 0;
  return Array.from({ length: seconds * 10 }, (_, i) => {
    const t = i * 100;
    if (!silent(t)) packets += 5;
    if (silent(t) || late(t)) madeUp += 4_800;
    const counters = [packets, madeUp, 4_800 * (i + 1)];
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

test("a correction of the made up sound is not sound, and a replaced connection is heard from its first played samples", () => {
  // [packets, made up, all], as Chromium reported them while every frame was dropped: the difference wanders by up to 214 samples.
  const outage = [
    [0, [5, 0, 48_000]],
    [100, [10, 3_052, 53_280]],
    [200, [15, 8_066, 58_080]],
    [300, [23, 12_862, 62_880]],
    [400, [34, 17_658, 67_680]],
    [500, [40, 22_804, 72_960]],
  ];
  // 45 of the 500 ms were still played: the first 46, less what the corrections took back.
  assert.equal(longestSoundGapMs(outage), 455);
  const replaced = [...outage, [600, null], [700, [1, 4_800, 4_800]], [800, [6, 4_800, 9_600]], [900, [11, 4_800, 14_400]]];
  assert.equal(longestSoundGapMs(replaced), 655);
});

test("a gap is as long as the sound that is missing, not as the samples around it", () => {
  const steady = Array.from({ length: 40 }, (_, i) => i * 100);
  const missing = (from, to) => steady.map((t) => [t, [t / 20, 48 * Math.max(0, Math.min(t, to) - from), 48 * t]]);
  for (const ms of [250, 900, 999, 1_000]) for (const from of [1_000, 1_030, 1_099]) assert.equal(longestSoundGapMs(missing(from, from + ms)), ms);
  assert.equal(longestSoundGapMs(missing(3_000, 9_999)), 900);
  assert.equal(longestSoundGapMs(missing(0, 0)), 0);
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
