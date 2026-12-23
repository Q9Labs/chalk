import assert from "node:assert/strict";
import { test } from "node:test";
import { chatLoss, concealedMs, handovers, joinLoss, mediaLoss, originLoss, stalls, strokeLoss, syncLoss } from "./deploy-hold-probe-criteria.mjs";

const people = ["a", "b"];
const gap = (from, to) => (t) => t >= from && t < to;

/** One guest's samples, ten a second: `away` says when Sync was gone, `silent` when nothing arrived from the other guest. */
const watched = (other, { seconds = 60, away = () => false, silent = () => false, roster = () => people } = {}) => {
  let packets = 0;
  return Array.from({ length: seconds * 10 }, (_, i) => {
    const t = i * 100;
    if (!silent(t)) packets += 5;
    const counters = [packets, silent(t) ? 48 * t : 0, 0];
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
  assert.equal(first.soundStoppedMs, 3_100);
  assert.equal(first.pictureStoppedMs, 3_100);
  assert.equal(second.soundStoppedMs, 100);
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
