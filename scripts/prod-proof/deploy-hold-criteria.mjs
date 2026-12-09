/**
 * The longest stretch in which a guest's received bytes for one remote track did not grow, from its samples in time order. The
 * microphones of the participants in `expected` are due from the first sample, so one that arrives late, or never, counts from there.
 */
export function longestGaps(ticks, guest, expected = []) {
  const last = new Map(expected.map((participantId) => [`${participantId}:microphone`, { bytes: null, grewAt: ticks[0].t }]));
  let worst = { ms: 0, track: null, endedAtMs: null };
  for (const { t, guests } of ticks) {
    for (const remote of guests[guest].remotes) {
      const key = `${remote.participantId}:${remote.source}`;
      const seen = last.get(key);
      if (!seen) {
        last.set(key, { bytes: remote.bytes, grewAt: t });
        continue;
      }
      // A new peer connection starts its counters again, so any change to a positive value is data that arrived.
      if (remote.bytes !== seen.bytes && remote.bytes > 0) {
        const gap = t - seen.grewAt;
        if (remote.source === "microphone" && gap > worst.ms) worst = { ms: gap, track: key, endedAtMs: t };
        last.set(key, { bytes: remote.bytes, grewAt: t });
      } else {
        last.set(key, { bytes: remote.bytes, grewAt: seen.grewAt });
      }
    }
  }
  const end = ticks.at(-1).t;
  for (const [key, seen] of last) {
    if (key.endsWith(":microphone") && end - seen.grewAt > worst.ms) worst = { ms: end - seen.grewAt, track: key, endedAtMs: end };
  }
  return worst;
}

/** What a deploy may cost a live call: Sync answers again within 10 s, and no guest's audio from another guest stops for more than 2 s. */
export const holdBounds = { syncGapMs: 10_000, mediaGapMs: 2_000 };

/**
 * The longest stretch in which a guest was not fully connected to Sync, from its samples in time order: its call was not live,
 * or Sync stopped answering its health probes (degraded or recovering). A deploy restarts Sync, so this is the Sync gap the guest saw.
 */
export function longestSyncGap(ticks, guest) {
  let worst = { ms: 0, fromMs: null, toMs: null };
  let since = null;
  for (const { t, guests } of ticks) {
    const sample = guests[guest];
    const connected = sample.reachable && sample.status === "live" && (sample.syncHealth ?? "healthy") === "healthy";
    if (!connected && since === null) since = t;
    if (connected && since !== null) {
      if (t - since > worst.ms) worst = { ms: t - since, fromMs: since, toMs: t };
      since = null;
    }
  }
  const end = ticks.at(-1).t;
  if (since !== null && end - since > worst.ms) worst = { ms: end - since, fromMs: since, toMs: end };
  return worst;
}

/**
 * A call survived the deploy when every guest stayed in it (reachable and never failed or left), its Sync gap stayed within
 * holdBounds.syncGapMs, no other guest's audio stopped reaching it for more than holdBounds.mediaGapMs, and it was live and
 * hearing every other guest in the last five seconds. The messages name guests by position, never by participant ID, because
 * they are printed to workflow logs.
 */
export function judgeCall(ticks, guestCount, expectedByGuest = []) {
  const failures = [];
  const lastWindow = ticks.filter((tick) => tick.t >= ticks.at(-1).t - 5000);
  const at = (t) => `+${Math.round((t - ticks[0].t) / 1000)}s`;
  for (let guest = 0; guest < guestCount; guest++) {
    const label = `guest ${guest + 1}`;
    const lost = ticks.find((tick) => !tick.guests[guest].reachable || ["failed", "left", "leaving", "idle"].includes(tick.guests[guest].status));
    if (lost) failures.push(`${label} was ${lost.guests[guest].reachable ? lost.guests[guest].status : "unreachable"} at ${at(lost.t)}`);
    const sync = longestSyncGap(ticks, guest);
    if (sync.ms > holdBounds.syncGapMs) failures.push(`${label} lost Sync for ${sync.ms} ms (${at(sync.fromMs)} to ${at(sync.toMs)}), over ${holdBounds.syncGapMs} ms`);
    const media = longestGaps(ticks, guest, expectedByGuest[guest]);
    if (media.ms > holdBounds.mediaGapMs) failures.push(`${label} heard nothing from one guest for ${media.ms} ms, over ${holdBounds.mediaGapMs} ms`);
    const end = lastWindow.at(-1).guests[guest];
    if (end.reachable && end.status !== "live") failures.push(`${label} was ${end.status} at the end`);
    if (end.errorCode) failures.push(`${label} ended with error ${end.errorCode}`);
    const mic = (tick) => tick.guests[guest].remotes.filter((remote) => remote.source === "microphone");
    const lastMic = mic(lastWindow.at(-1));
    if (lastMic.length < guestCount - 1) failures.push(`${label} hears ${lastMic.length} of ${guestCount - 1} other guests at the end`);
    for (const remote of lastMic) {
      // Growth between two consecutive samples, so a counter that restarted on a new peer connection still counts once it grows.
      const growing = lastWindow.slice(1).some((tick, i) => {
        const before = mic(lastWindow[i]).find((entry) => entry.participantId === remote.participantId);
        const now = mic(tick).find((entry) => entry.participantId === remote.participantId);
        return before && now && now.bytes !== before.bytes && now.bytes > 0;
      });
      if (!growing) failures.push(`${label} receives no audio from one of the other guests in the last 5s`);
    }
  }
  return failures;
}

/**
 * The Recording survived when the recording guest never saw another Recording or this one fail or stop, and its last sample shows this
 * Recording still recording. A sample with no Recording is allowed in between (Sync recovering), never at the end.
 */
export function judgeRecording(ticks, recordingId) {
  const seen = ticks.map((tick) => ({ t: tick.t, recording: tick.guests[0].recording })).filter((entry) => entry.recording);
  if (seen.length === 0) return ["the recording guest never saw the Recording"];
  const failures = [];
  const other = seen.find((entry) => entry.recording.id !== recordingId);
  if (other) failures.push("the recording guest saw a different Recording during the hold");
  const broken = seen.find((entry) => ["failed", "stopped", "stopping"].includes(entry.recording.status));
  if (broken) failures.push(`the Recording was ${broken.recording.status} at +${Math.round((broken.t - ticks[0].t) / 1000)}s`);
  const final = ticks.at(-1).guests[0].recording;
  if (!final) failures.push("the recording guest saw no Recording at the end");
  else if (final.status !== "recording") failures.push(`the Recording was ${final.status} at the end`);
  return failures;
}

/**
 * Takes a sample, then decides whether the hold is over, so the sample that reaches the end of the tail is always taken and judged.
 * `sample(t)` records one tick and returns when the deploy ended (null while it has not).
 */
export async function sampleUntilTail({ now, wait, sample, tailMs, intervalMs }) {
  while (true) {
    const t = now();
    const doneAtMs = await sample(t);
    if (doneAtMs !== null && t - doneAtMs >= tailMs) return;
    await wait(Math.max(0, intervalMs - (now() - t)));
  }
}
