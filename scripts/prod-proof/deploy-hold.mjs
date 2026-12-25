import { access } from "node:fs/promises";
import { launchGuests } from "./media.mjs";
import { availableSource, createEpisode, createSpace, exportProof, startCapture } from "./proofs.mjs";
import { sampleGuest } from "./long-call.mjs";
import { judgeCall, judgeRecording, longestGaps, longestSyncGap, sampleUntilTail } from "./deploy-hold-criteria.mjs";
import { startHoldProbe } from "./deploy-hold-probe.mjs";
import { holdLoss, lossFailures } from "./deploy-hold-probe-criteria.mjs";
import { recordingSamples, recordingSoundFailures } from "./deploy-hold-recording.mjs";
import { joinWebTab } from "./deploy-hold-web.mjs";
import { check, mediaPlane, save } from "./runtime.mjs";

const sampleIntervalMs = 500;
const settleMs = 20_000;
const tailMs = 90_000;
const guestsPerCall = Number(process.env.DEPLOY_HOLD_GUESTS ?? 3);
const callCount = Number(process.env.DEPLOY_HOLD_CALLS ?? 3);
const startedFile = process.env.DEPLOY_HOLD_STARTED_FILE;
const doneFile = process.env.DEPLOY_HOLD_DONE_FILE;
const maxHoldMs = Number(process.env.DEPLOY_HOLD_MAX_MS ?? 25 * 60_000);
// A smaller camera, as WIDTHxHEIGHT, lets one machine hold many calls.
const [width, height] = (process.env.DEPLOY_HOLD_CAMERA ?? "1280x720").split("x").map(Number);
const camera = { width, height };
// The first call records and has a web app tab in it, unless CHALK_PROOF_RECORDING=off or DEPLOY_HOLD_WEB_TAB=off.
const recording = process.env.CHALK_PROOF_RECORDING !== "off";
// Exporting the finished Recording starts a render machine, so only the run that judges its sound asks for it.
const judgeSound = process.env.DEPLOY_HOLD_EXPORT === "on";
const webTab = process.env.DEPLOY_HOLD_WEB_TAB !== "off";
// Health addresses to ask during the hold, as name=url pairs separated by commas.
const origins = Object.fromEntries(
  (process.env.DEPLOY_HOLD_ORIGINS ?? "")
    .split(",")
    .filter(Boolean)
    .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
);

const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Holds several calls open while an operator deploys the API host, then judges each call: whether every guest stayed in it, the longest
 * Sync gap and the longest media gap each guest saw. The first call also records and has the deployed web app in it: its Recording must
 * keep recording through the deploy and finalize after it, and the web tab must never reload.
 * The deploy is outside this proof. It reads DEPLOY_HOLD_STARTED_FILE and DEPLOY_HOLD_DONE_FILE, which the operator (or
 * scripts/nightly-host-proof/run --hold-call) creates when the deploy starts and when it ends.
 */
export async function deployHoldProof(run, receiver) {
  check(startedFile && doneFile, "DEPLOY_HOLD_STARTED_FILE and DEPLOY_HOLD_DONE_FILE are required");
  check(!(await exists(doneFile)), `${doneFile} exists from an earlier run: remove it before the proof starts`);
  const joined = await joinCalls(run, receiver);
  const probe = await startHoldProbe(run, joined, receiver.origin, origins);
  const hold = await holdThroughDeploy(run, joined);
  const seen = await probe.stop();
  await save(`${run.directory}/deploy-hold-probe.json`, seen);
  const results = [];
  for (const call of joined) results.push(await judgeHeldCall(run, call, hold.readyAtMs));
  const evidence = {
    deployStartedAtMs: hold.deployStartedAtMs,
    deployDoneAtMs: hold.deployDoneAtMs,
    holdMs: Date.now() - hold.startedAtMs,
    callsLive: results.length,
    longestAudioGapMs: Math.max(...results.map((result) => result.longestAudioGapMs)),
    longestSyncGapMs: Math.max(...results.map((result) => result.longestSyncGapMs)),
    results,
    loss: holdLoss(seen),
  };
  await save(`${run.directory}/deploy-hold.json`, { evidence, ticks: joined.map((call) => ({ plane: mediaPlane, ticks: call.ticks })) });
  for (const call of joined) await call.web?.leave();
  // Ending the Episode stops its Capture and finalizes the Recording, which must then become available.
  for (const call of joined) await call.end();
  for (const call of joined) for (const page of call.guests.pages) await page.context().close();
  const recorded = joined.find((call) => call.recordingId);
  if (recorded) evidence.recordingFinalized = await recordingFinalized(run, results[recorded.index]);
  if (evidence.recordingFinalized && judgeSound) await judgeRecordingSound(run, results[recorded.index], hold);
  evidence.callsSurvived = results.filter((result) => result.survived).length;
  console.log(`DEPLOY_HOLD_RESULT ${JSON.stringify(evidence)}`);
  const failures = results.flatMap((result) => result.failures.map((failure) => `call ${result.call}: ${failure}`));
  const lost = lossFailures(evidence.loss);
  check(evidence.callsSurvived === evidence.callsLive, `${evidence.callsLive - evidence.callsSurvived} of ${evidence.callsLive} calls did not survive the deploy: ${failures.join("; ")}`);
  check(lost.length === 0, `The deploy cost the people in the calls something: ${lost.join("; ")}`);
  return evidence;
}

async function joinCalls(run, receiver) {
  const joined = [];
  for (let index = 0; index < callCount; index++) {
    const space = await createSpace(run);
    check(!joined.some((call) => call.space.id === space.id), `Calls ${index} and ${index + 1} would share Space ${space.id}: unset the pinned Space variable`);
    const { episode, end } = await createEpisode(run, space);
    const guests = await launchGuests(run, space, episode, "", receiver.origin, true, guestsPerCall, { camera });
    const call = { index, space, episode, guests, end, ticks: [], ids: new Set(guests.participants) };
    joined.push(call);
    if (index === 0 && recording) {
      run.episodeId = episode.id;
      await startCapture(run, guests.pages);
      call.recordingId = run.recordingId;
    }
    if (index === 0 && webTab) call.web = await joinWebTab(run, space);
    console.log(`Call ${index + 1}: ${guestsPerCall} guests on ${mediaPlane}${call.recordingId ? ", recording" : ""}${call.web ? ", web tab" : ""}`);
  }
  return joined;
}

// Samples every call until the tail after the deploy has passed, and says when the calls settled and when the deploy started and ended.
function holdThroughDeploy(run, joined) {
  const hold = { startedAtMs: Date.now(), readyAtMs: null, deployStartedAtMs: null, deployDoneAtMs: null };
  return sampleUntilTail({
    now: () => Date.now(),
    wait: (ms) => run.wait(ms),
    tailMs,
    intervalMs: sampleIntervalMs,
    sample: async (t) => {
      const sampled = await Promise.all(joined.map((call) => Promise.all(call.guests.pages.map(sampleGuest))));
      // Judge only the proof guests' audio: the web tab's own microphone is not part of the media this proof measures.
      joined.forEach((call, i) => call.ticks.push({ t, guests: sampled[i].map((sample) => ({ ...sample, remotes: sample.remotes.filter((remote) => call.ids.has(remote.participantId)) })) }));
      await markHold(hold, t);
      check(t - hold.startedAtMs < maxHoldMs, `The deploy did not finish within ${maxHoldMs / 1000}s of the call start`);
      return hold.deployDoneAtMs;
    },
  }).then(() => hold);
}

async function markHold(hold, t) {
  if (hold.readyAtMs === null && t - hold.startedAtMs >= settleMs) {
    hold.readyAtMs = t;
    console.log(`DEPLOY_HOLD_READY ${t}`);
  }
  if (hold.readyAtMs !== null && hold.deployStartedAtMs === null && (await exists(startedFile))) {
    hold.deployStartedAtMs = t;
    console.log(`DEPLOY_HOLD_STARTED ${t}`);
  }
  if (hold.deployStartedAtMs !== null && hold.deployDoneAtMs === null && (await exists(doneFile))) {
    hold.deployDoneAtMs = t;
    console.log(`DEPLOY_HOLD_DONE ${t}`);
  }
}

// Judges one call from the moment the calls settled: every other guest's microphone is due from there.
async function judgeHeldCall(run, call, readyAtMs) {
  const ticks = call.ticks.filter((tick) => tick.t >= readyAtMs);
  const participants = call.guests.participants;
  const expected = participants.map((own) => participants.filter((id) => id !== own));
  const live = await run.apiRequest("GET", `${run.tenantPath}/spaces/${call.space.id}/episodes/${call.episode.id}`).then(
    (episode) => episode.status,
    (error) => `unreadable: ${error.message}`,
  );
  const failures = judgeCall(ticks, guestsPerCall, expected);
  if (live !== "active") failures.push(`Episode status is ${live}`);
  if (call.recordingId) failures.push(...judgeRecording(ticks, call.recordingId));
  const web = call.web ? await call.web.judge() : null;
  if (web) failures.push(...web.failures);
  const gaps = expected.map((ids, guest) => longestGaps(ticks, guest, ids));
  const worst = gaps.reduce((a, b) => (b.ms > a.ms ? b : a));
  const syncGaps = expected.map((_, guest) => longestSyncGap(ticks, guest).ms);
  return {
    call: call.index + 1,
    plane: mediaPlane,
    survived: failures.length === 0,
    failures,
    longestAudioGapMs: worst.ms,
    longestAudioGapEndedAtMs: worst.endedAtMs,
    samplesNotLive: ticks.flatMap((tick) => tick.guests).filter((sample) => !sample.reachable || sample.status !== "live").length,
    gapsByGuestMs: gaps.map((gap) => gap.ms),
    longestSyncGapMs: Math.max(...syncGaps),
    syncGapsByGuestMs: syncGaps,
    ...(call.recordingId ? { recording: true } : {}),
    ...(web ? { webTab: web.evidence } : {}),
  };
}

// The ended call's Recording must become available; a failure here fails the call that recorded.
async function recordingFinalized(run, result) {
  const failure = await availableSource(run).then(
    () => null,
    (error) => error.message,
  );
  if (failure === null) return true;
  result.survived = false;
  result.failures.push(`the Recording did not finalize after the deploy: ${failure}`);
  return false;
}

// The finished Recording must hold every guest's sound, without a hole, for at least as long as the call was held.
async function judgeRecordingSound(run, result, hold) {
  await exportProof(run);
  const failures = recordingSoundFailures(await recordingSamples(`${run.directory}/export.mp4`), guestsPerCall, (hold.deployDoneAtMs + tailMs - hold.readyAtMs) / 1000);
  result.failures.push(...failures);
  result.survived &&= failures.length === 0;
}
