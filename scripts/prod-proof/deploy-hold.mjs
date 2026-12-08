import { access } from "node:fs/promises";
import { launchGuests } from "./media.mjs";
import { availableSource, createEpisode, createSpace, startCapture } from "./proofs.mjs";
import { sampleGuest } from "./long-call.mjs";
import { judgeCall, judgeRecording, longestGaps, longestSyncGap } from "./deploy-hold-criteria.mjs";
import { joinWebTab } from "./deploy-hold-web.mjs";
import { check, mediaPlane, save } from "./runtime.mjs";

const sampleIntervalMs = 500;
const settleMs = 20_000;
const tailMs = 90_000;
const guestsPerCall = 3;
const callCount = Number(process.env.DEPLOY_HOLD_CALLS ?? 3);
const startedFile = process.env.DEPLOY_HOLD_STARTED_FILE;
const doneFile = process.env.DEPLOY_HOLD_DONE_FILE;
const maxHoldMs = Number(process.env.DEPLOY_HOLD_MAX_MS ?? 25 * 60_000);
// The first call records and has a web app tab in it, unless CHALK_PROOF_RECORDING=off or DEPLOY_HOLD_WEB_TAB=off.
const recording = process.env.CHALK_PROOF_RECORDING !== "off";
const webTab = process.env.DEPLOY_HOLD_WEB_TAB !== "off";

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
  const joined = [];
  for (let index = 0; index < callCount; index++) {
    const space = await createSpace(run);
    check(!joined.some((call) => call.space.id === space.id), `Calls ${index} and ${index + 1} would share Space ${space.id}: unset the pinned Space variable`);
    const { episode, end } = await createEpisode(run, space);
    const guests = await launchGuests(run, space, episode, "", receiver.origin, true, guestsPerCall);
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
  const startedAtMs = Date.now();
  let deployStartedAtMs = null;
  let deployDoneAtMs = null;
  let announced = false;
  while (true) {
    const t = Date.now();
    const sampled = await Promise.all(joined.map((call) => Promise.all(call.guests.pages.map(sampleGuest))));
    // Judge only the proof guests' audio: the web tab's own microphone is not part of the media this proof measures.
    joined.forEach((call, i) => call.ticks.push({ t, guests: sampled[i].map((sample) => ({ ...sample, remotes: sample.remotes.filter((remote) => call.ids.has(remote.participantId)) })) }));
    if (!announced && t - startedAtMs >= settleMs) {
      announced = true;
      console.log(`DEPLOY_HOLD_READY ${t}`);
    }
    if (deployStartedAtMs === null && (await exists(startedFile))) {
      deployStartedAtMs = t;
      console.log(`DEPLOY_HOLD_STARTED ${t}`);
    }
    if (deployStartedAtMs !== null && deployDoneAtMs === null && (await exists(doneFile))) {
      deployDoneAtMs = t;
      console.log(`DEPLOY_HOLD_DONE ${t}`);
    }
    if (deployDoneAtMs !== null && t - deployDoneAtMs >= tailMs) break;
    check(t - startedAtMs < maxHoldMs, `The deploy did not finish within ${maxHoldMs / 1000}s of the call start`);
    await run.wait(Math.max(0, sampleIntervalMs - (Date.now() - t)));
  }
  const results = [];
  for (const call of joined) {
    const live = await run.apiRequest("GET", `${run.tenantPath}/spaces/${call.space.id}/episodes/${call.episode.id}`).then(
      (episode) => episode.status,
      (error) => `unreadable: ${error.message}`,
    );
    const failures = judgeCall(call.ticks, guestsPerCall);
    if (live !== "active") failures.push(`Episode status is ${live}`);
    if (call.recordingId) failures.push(...judgeRecording(call.ticks, call.recordingId));
    const web = call.web ? await call.web.judge() : null;
    if (web) failures.push(...web.failures);
    const gaps = Array.from({ length: guestsPerCall }, (_, guest) => longestGaps(call.ticks, guest));
    const worst = gaps.reduce((a, b) => (b.ms > a.ms ? b : a));
    const syncGaps = Array.from({ length: guestsPerCall }, (_, guest) => longestSyncGap(call.ticks, guest).ms);
    const offLive = call.ticks.flatMap((tick) => tick.guests.map((sample, guest) => ({ t: tick.t, guest, live: sample.reachable && sample.status === "live" }))).filter((entry) => !entry.live);
    results.push({
      call: call.index + 1,
      plane: mediaPlane,
      survived: failures.length === 0,
      failures,
      longestAudioGapMs: worst.ms,
      longestAudioGapEndedAtMs: worst.endedAtMs,
      samplesNotLive: offLive.length,
      gapsByGuestMs: gaps.map((gap) => gap.ms),
      longestSyncGapMs: Math.max(...syncGaps),
      syncGapsByGuestMs: syncGaps,
      ...(call.recordingId ? { recording: true } : {}),
      ...(web ? { webTab: web.evidence } : {}),
    });
  }
  const evidence = {
    deployStartedAtMs,
    deployDoneAtMs,
    holdMs: Date.now() - startedAtMs,
    callsLive: results.length,
    callsSurvived: results.filter((result) => result.survived).length,
    longestAudioGapMs: Math.max(...results.map((result) => result.longestAudioGapMs)),
    longestSyncGapMs: Math.max(...results.map((result) => result.longestSyncGapMs)),
    results,
  };
  await save(`${run.directory}/deploy-hold.json`, { evidence, ticks: joined.map((call) => ({ plane: mediaPlane, ticks: call.ticks })) });
  for (const call of joined) await call.web?.leave();
  // Ending the Episode stops its Capture and finalizes the Recording, which must then become available.
  for (const call of joined) await call.end();
  for (const call of joined) for (const page of call.guests.pages) await page.context().close();
  const recorded = joined.find((call) => call.recordingId);
  if (recorded) {
    const finalized = await availableSource(run).then(
      () => null,
      (error) => error.message,
    );
    evidence.recordingFinalized = finalized === null;
    if (finalized) {
      const result = evidence.results[recorded.index];
      result.survived = false;
      result.failures.push(`the Recording did not finalize after the deploy: ${finalized}`);
      evidence.callsSurvived = evidence.results.filter((entry) => entry.survived).length;
    }
  }
  console.log(`DEPLOY_HOLD_RESULT ${JSON.stringify(evidence)}`);
  check(evidence.callsSurvived === evidence.callsLive, `${evidence.callsLive - evidence.callsSurvived} of ${evidence.callsLive} calls did not survive the deploy: ${evidence.results.flatMap((result) => result.failures.map((failure) => `call ${result.call}: ${failure}`)).join("; ")}`);
  return evidence;
}
