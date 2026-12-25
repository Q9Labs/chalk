// Turns the 100 ms samples of deploy-hold-probe.mjs into the seconds each guest lost. Every function takes what `stop()` returned.

const audioHz = 48_000;
// Sound is back once a whole interval between two samples was played. Undisturbed intervals had 0.9 to 1.2 of theirs, because packets are 20 ms.
const wholeShare = 0.7;
// The last strokes and messages were still on their way when the call was read.
const deliveryGraceMs = 3_000;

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

/**
 * The most sound of the other guest that was missing in one go, in ms: the time that passed less the received sound that left the
 * browser's buffer to be played (`jitterBufferEmittedCount`). Packets also count when they come too late to be played, and the count
 * of made up samples drifts by some ms during silence; this one stands still. It ends only when a whole interval was played, so a
 * syllable between two holes does not split them, and every interval counts once. Measured against the made up samples of 52 gaps in
 * Chromium it is right to about 30 ms, in one of them to 64.
 */
export function longestSoundGapMs(points) {
  let gap = 0;
  let longest = 0;
  let [before, last] = soundAt(points[0], 0);
  for (const point of points.slice(1)) {
    const [at, played] = soundAt(point, last);
    const elapsedMs = at - before;
    // A replaced connection starts at zero again.
    const playedMs = ((played < last ? played : played - last) / audioHz) * 1000;
    gap = Math.max(0, gap + elapsedMs - playedMs);
    longest = Math.max(longest, gap);
    if (elapsedMs > 0 && playedMs >= elapsedMs * wholeShare) gap = 0;
    before = at;
    last = played;
  }
  return Math.round(longest);
}

// Chromium hands out one report for 50 ms, so its own time counts, not the time it was asked. Without a report nothing was played.
const soundAt = ([t, value], last) => (value === null ? [t, last] : [value[3], value[2]]);

/** What each guest lost of every other guest's microphone and camera. */
export function mediaLoss({ participants, guests }) {
  return guests.flatMap(({ samples }, guest) =>
    participants.flatMap((participantId, from) => {
      if (from === guest) return [];
      const sound = counters(samples, participantId, "microphone");
      const picture = counters(samples, participantId, "camera");
      const [stopped] = stalls(
        picture.map(([t, value]) => [t, value?.[1] ?? null]),
        0,
      );
      return [{ guest: guest + 1, from: from + 1, soundStoppedMs: longestSoundGapMs(sound), soundConcealedMs: concealedMs(sound), pictureStoppedMs: stopped?.ms ?? 0 }];
    }),
  );
}

/** How long each guest was not fully connected to Sync, and the fewest people of the call it ever showed. */
export function syncLoss({ participants, guests }) {
  return guests.map(({ samples }, guest) => {
    let since = null;
    const gaps = [];
    for (const { t, status, syncHealth } of [...samples, { t: samples.at(-1).t, status: "live", syncHealth: "healthy" }]) {
      const connected = status === "live" && syncHealth === "healthy";
      if (!connected) since ??= t;
      else if (since !== null) {
        gaps.push({ fromMs: since, ms: t - since });
        since = null;
      }
    }
    const fewest = Math.min(...samples.map(({ people }) => participants.filter((id) => people.includes(id)).length));
    return { guest: guest + 1, longestMs: Math.max(0, ...gaps.map(({ ms }) => ms)), totalMs: gaps.reduce((sum, { ms }) => sum + ms, 0), gaps, fewestPeople: fewest };
  });
}

const deliveryLoss = (sent, guests, arrivals) => {
  const due = sent.filter(({ sentAt }) => sentAt < sent.at(-1).sentAt - deliveryGraceMs);
  return guests.slice(1).map((seen, index) => {
    const delays = due.map(({ id, sentAt }) => (seen[arrivals][id] === undefined ? null : seen[arrivals][id] - sentAt));
    return { guest: index + 2, sent: due.length, refused: due.filter(({ error }) => error).length, lost: delays.filter((ms) => ms === null).length, slowestMs: Math.max(0, ...delays.filter((ms) => ms !== null)) };
  });
};

/** Strokes that never reached another guest, and the slowest one that did. */
export const strokeLoss = ({ guests, strokes }) => deliveryLoss(strokes, guests, "arrived");

/** Chat messages that never showed for another guest, and the slowest one that did. */
export const chatLoss = ({ guests, messages }) => deliveryLoss(messages, guests, "read");

/**
 * The times everybody was moved to another Sync: gaps of all calls that lie within `apartMs` of each other are one handover. `closestMs`
 * is the least time one person had between being back from one handover and being moved again by the next.
 */
export function handovers(calls, apartMs = 5_000) {
  const gaps = calls.flatMap((call, index) => syncLoss(call).flatMap(({ guest, gaps: own }) => own.map((gap) => ({ ...gap, person: `${index + 1}.${guest}` })))).sort((a, b) => a.fromMs - b.fromMs);
  const found = [];
  const back = new Map();
  for (const { fromMs, ms, person } of gaps) {
    if (!found.length || fromMs - found.at(-1).endMs > apartMs) found.push({ startMs: fromMs, endMs: fromMs, times: [], people: new Set(), closestMs: null });
    const handover = found.at(-1);
    if (back.has(person)) handover.closestMs = Math.min(handover.closestMs ?? Infinity, fromMs - back.get(person));
    back.set(person, fromMs + ms);
    handover.endMs = Math.max(handover.endMs, fromMs + ms);
    handover.people.add(person);
    handover.times.push(ms);
  }
  return found.map(({ startMs, endMs, times, people, closestMs }) => {
    times.sort((a, b) => a - b);
    return { startMs, tookMs: endMs - startMs, people: people.size, gaps: times.length, p50Ms: times[Math.ceil(times.length * 0.5) - 1], p95Ms: times[Math.ceil(times.length * 0.95) - 1], worstMs: times.at(-1), closestMs };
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

export const holdLoss = ({ calls, joins, answers }) => ({
  calls: calls.map((call) => ({ media: mediaLoss(call), sync: syncLoss(call), strokes: strokeLoss(call), chat: chatLoss(call) })),
  handovers: handovers(calls),
  joins: joinLoss({ joins }),
  origins: originLoss({ answers }),
});

/** The longest a release may keep one person from hearing another. */
const soundStoppedBoundMs = 1_000;

/** What a release and a rollback may never cost, as failures. The messages name people by position: they are printed to workflow logs. */
export function lossFailures({ calls, joins }) {
  const failures = joins.failed ? [`${joins.failed} of ${joins.tried} joins failed (${joins.errors.join("; ")})`] : [];
  if (joins.tried === 0) failures.push("nobody tried to join");
  calls.forEach(({ media, sync, strokes, chat }, index) => {
    const add = (failure) => failures.push(`call ${index + 1}: ${failure}`);
    for (const { guest, from, soundStoppedMs } of media) if (soundStoppedMs >= soundStoppedBoundMs) add(`guest ${guest} did not hear guest ${from} for ${soundStoppedMs} ms`);
    for (const { guest, fewestPeople } of sync) if (fewestPeople < sync.length) add(`guest ${guest} saw only ${fewestPeople} of ${sync.length} people`);
    for (const { guest, lost } of strokes) if (lost) add(`guest ${guest} never got ${lost} board changes`);
    for (const { guest, lost } of chat) if (lost) add(`guest ${guest} never got ${lost} chat messages`);
  });
  return failures;
}
