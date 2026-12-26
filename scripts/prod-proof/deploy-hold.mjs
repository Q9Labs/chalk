import { access } from "node:fs/promises";
import { launchGuests } from "./media.mjs";
import { createEpisode, createSpace } from "./proofs.mjs";
import { sampleGuest } from "./long-call.mjs";
import { judgeCall, longestGaps } from "./deploy-hold-criteria.mjs";
import { check, mediaPlane, save } from "./runtime.mjs";

const sampleIntervalMs = 500;
const settleMs = 20_000;
const tailMs = 90_000;
const guestsPerCall = 3;
const callCount = 3;
const startedFile = process.env.DEPLOY_HOLD_STARTED_FILE;
const doneFile = process.env.DEPLOY_HOLD_DONE_FILE;
const maxHoldMs = Number(process.env.DEPLOY_HOLD_MAX_MS ?? 25 * 60_000);

const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Holds several calls open while an operator deploys the API host, then judges each call: how many were live, how many survived and the longest media gap.
 * The deploy is outside this proof. It reads DEPLOY_HOLD_STARTED_FILE and DEPLOY_HOLD_DONE_FILE, which the operator creates when the deploy starts and when it ends.
 */
export async function deployHoldProof(run, receiver) {
  if (process.env.OLD_JOINS) return (await import("./old-joins.mjs")).oldJoins(run, receiver);
  if (process.env.OLD_BOARDS) return (await import("./old-boards.mjs")).oldBoards(run, receiver, (await import("./held-classes.mjs")).stroke);
  if (process.env.CLASSES_OUT) return (await import("./held-classes.mjs")).heldClasses(run, receiver);
  check(startedFile && doneFile, "DEPLOY_HOLD_STARTED_FILE and DEPLOY_HOLD_DONE_FILE are required");
  check(!(await exists(doneFile)), `${doneFile} exists from an earlier run: remove it before the proof starts`);
  const joined = [];
  for (let index = 0; index < callCount; index++) {
    const space = await createSpace(run);
    check(!joined.some((call) => call.space.id === space.id), `Calls ${index} and ${index + 1} would share Space ${space.id}: unset the pinned Space variable`);
    const { episode, end } = await createEpisode(run, space);
    const guests = await launchGuests(run, space, episode, "", receiver.origin, true, guestsPerCall);
    joined.push({ index, space, episode, guests, end, ticks: [] });
    console.log(`Call ${index + 1}: ${guestsPerCall} guests on ${mediaPlane}`);
  }
  const startedAtMs = Date.now();
  let deployStartedAtMs = null;
  let deployDoneAtMs = null;
  let announced = false;
  while (true) {
    const t = Date.now();
    const sampled = await Promise.all(joined.map((call) => Promise.all(call.guests.pages.map(sampleGuest))));
    joined.forEach((call, i) => call.ticks.push({ t, guests: sampled[i] }));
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
    const gaps = Array.from({ length: guestsPerCall }, (_, guest) => longestGaps(call.ticks, guest));
    const worst = gaps.reduce((a, b) => (b.ms > a.ms ? b : a));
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
    });
  }
  const evidence = {
    deployStartedAtMs,
    deployDoneAtMs,
    holdMs: Date.now() - startedAtMs,
    callsLive: results.length,
    callsSurvived: results.filter((result) => result.survived).length,
    longestAudioGapMs: Math.max(...results.map((result) => result.longestAudioGapMs)),
    results,
  };
  await save(`${run.directory}/deploy-hold.json`, { evidence, ticks: joined.map((call) => ({ plane: mediaPlane, ticks: call.ticks })) });
  console.log(`DEPLOY_HOLD_RESULT ${JSON.stringify(evidence)}`);
  for (const call of joined) await call.end();
  for (const call of joined) for (const page of call.guests.pages) await page.context().close();
  check(evidence.callsSurvived === evidence.callsLive, `${evidence.callsLive - evidence.callsSurvived} of ${evidence.callsLive} calls did not survive the deploy`);
  return evidence;
}
