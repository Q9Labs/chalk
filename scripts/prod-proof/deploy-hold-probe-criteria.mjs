// Turns the 100 ms samples of deploy-hold-probe.mjs into the seconds each guest lost. Every function takes what `stop()` returned.

const audioHz = 48_000;
// The last strokes were still on their way when the call was read.
const strokeGraceMs = 3_000;

/** The stretches, longest first, in which a counter did not move, from [t, value] pairs in time order. A value of null is a counter that was not there. */
export function stalls(points, minimumMs) {
  const found = [];
  let since = points[0]?.[0];
  let last = points[0]?.[1] ?? null;
  for (const [t, value] of points.slice(1)) {
    if (value === null || value === last) continue;
    if (t - since >= minimumMs) found.push({ fromMs: since, ms: t - since });
    last = value;
    since = t;
  }
  const end = points.at(-1)?.[0];
  if (end - since >= minimumMs) found.push({ fromMs: since, ms: end - since });
  return found.sort((a, b) => b.ms - a.ms);
}

const counters = (samples, participantId, source) => samples.map(({ t, remotes }) => [t, remotes.find((remote) => remote.participantId === participantId && remote.source === source)?.counters ?? null]);

/** Sound the browser had to make up because it did not arrive, in ms. A replaced connection starts its counter again, so only growth counts. */
export function concealedMs(points) {
  let total = 0;
  let last = null;
  for (const [, value] of points) {
    if (value === null) continue;
    if (last !== null && value[1] > last) total += value[1] - last;
    last = value[1];
  }
  return Math.round((total / audioHz) * 1000);
}

const longest = (points, index) =>
  stalls(
    points.map(([t, value]) => [t, value?.[index] ?? null]),
    0,
  )[0]?.ms ?? 0;

/** What each guest lost of every other guest's microphone and camera. */
export function mediaLoss({ participants, guests }) {
  return guests.flatMap(({ samples }, guest) =>
    participants.flatMap((participantId, from) => {
      if (from === guest) return [];
      const sound = counters(samples, participantId, "microphone");
      const picture = counters(samples, participantId, "camera");
      return [{ guest: guest + 1, from: from + 1, soundStoppedMs: longest(sound, 0), soundConcealedMs: concealedMs(sound), pictureStoppedMs: longest(picture, 1) }];
    }),
  );
}

/** How long each guest was not fully connected to Sync, and the fewest people of the call it ever showed. */
export function syncLoss({ participants, guests }) {
  return guests.map(({ samples }, guest) => {
    let since = null;
    let worst = 0;
    let total = 0;
    for (const { t, status, syncHealth } of [...samples, { t: samples.at(-1).t, status: "live", syncHealth: "healthy" }]) {
      const connected = status === "live" && syncHealth === "healthy";
      if (!connected) since ??= t;
      else if (since !== null) {
        worst = Math.max(worst, t - since);
        total += t - since;
        since = null;
      }
    }
    const fewest = Math.min(...samples.map(({ people }) => participants.filter((id) => people.includes(id)).length));
    return { guest: guest + 1, longestMs: worst, totalMs: total, fewestPeople: fewest };
  });
}

/** Strokes that never reached another guest, and the slowest one that did. */
export function strokeLoss({ guests, strokes: drawn }) {
  const strokes = drawn.filter(({ sentAt }) => sentAt < drawn.at(-1).sentAt - strokeGraceMs);
  return guests.slice(1).map(({ arrived }, index) => {
    const delays = strokes.map(({ id, sentAt }) => (arrived[id] === undefined ? null : arrived[id] - sentAt));
    return { guest: index + 2, sent: strokes.length, refused: strokes.filter(({ error }) => error).length, lost: delays.filter((ms) => ms === null).length, slowestMs: Math.max(0, ...delays.filter((ms) => ms !== null)) };
  });
}

/** How many joins failed, the slowest and the usual one. */
export function joinLoss({ joins }) {
  const done = joins
    .filter(({ error }) => !error)
    .map(({ ms }) => ms)
    .sort((a, b) => a - b);
  return { tried: joins.length, failed: joins.filter(({ error }) => error).length, slowestMs: done.at(-1) ?? null, usualMs: done[Math.floor(done.length / 2)] ?? null, errors: [...new Set(joins.map(({ error }) => error).filter(Boolean))] };
}

/** How long each origin answered anything but 200, by the time each request was sent. */
export function originLoss({ answers }) {
  return Object.fromEntries(
    Object.entries(answers).map(([name, list]) => {
      const sorted = [...list].sort((a, b) => a.t - b.t);
      let since = null;
      let worst = 0;
      for (const { t, status } of sorted) {
        if (status !== 200) since ??= t;
        else if (since !== null) {
          worst = Math.max(worst, t - since);
          since = null;
        }
      }
      if (since !== null) worst = Math.max(worst, sorted.at(-1).t - since);
      const refused = sorted.filter(({ status }) => status !== 200);
      return [name, { asked: sorted.length, refused: refused.length, downMs: worst, slowestMs: Math.max(0, ...sorted.filter(({ status }) => status === 200).map(({ ms }) => ms)), statuses: [...new Set(refused.map(({ status }) => status))] }];
    }),
  );
}

export const holdLoss = (seen) => ({ media: mediaLoss(seen), sync: syncLoss(seen), strokes: strokeLoss(seen), joins: joinLoss(seen), origins: originLoss(seen) });
