#!/usr/bin/env node
// What Data Saver does to one person's downlink, and that it changes nothing for anyone else, measured from three real SDK clients
// through the real Chalk SFU.
//
//   scripts/prod-proof/bad-network-host --scenarios clean    # on a fresh Linux machine: boots the stack bad-network uses
//   set -a; . ~/.cache/chalk-bad-network-stack/proof.env; set +a
//   node scripts/prod-proof/data-saver.mjs --host-ip "$(ip -4 -o route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')"
//
// Guests A, B and C publish a tone and the SDK's own camera layers. B's browser runs in netlab.py's namespace. The run:
//   1. measures every guest's downlink with Data Saver off (baseline);
//   2. gives B's link 8% loss each way until B's client offers Data Saver (`media.dataSaverSuggested`), then clears the loss;
//   3. turns B's Data Saver to low_video, then audio_only, then off, measuring every guest in each. Turning Data Saver on turns
//      B's camera off; the run turns it back on, so A and C receive the same streams in every phase and any change they saw
//      would be Data Saver leaking out of B's call.
// Each window is 12 s after an 8 s settle. Output: .private/prod-proof/<run>/data-saver.json, printed too. The exit code is non-zero
// when the run fails, never because a number is bad: the reader judges the numbers.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { check, errorEvidence, loadConfig, publicFailure, save } from "./runtime.mjs";
import { cleanupRun, startRun, sweptRun } from "./cleanup.mjs";
import { launchGuests } from "./media.mjs";
import { createSpace, episodeEnd, prepareIntegration } from "./proofs.mjs";
import { startTrackedEpisode } from "./tracked-episode.mjs";
import { installLatencyProbe } from "./latency-probe.mjs";
import { startNetlab } from "./netlab.mjs";

const readyTimeoutMs = 60_000;
const settleMs = 8_000;
const windowMs = 12_000;
const suggestTimeoutMs = 90_000;
const NAMES = ["A", "B", "C"];
const B = 1;

async function joinAndWait(page, join, label) {
  const id = randomUUID();
  await page.evaluate((watch) => window.proofLatency.arm(watch.id, [{ name: "ready", kind: "ready" }], watch.timeoutMs), { id, timeoutMs: readyTimeoutMs });
  await page.evaluate((step) => window.proofLatency.act("join", step), join);
  const [seen] = await page.evaluate((watch) => window.proofLatency.result(watch), id);
  check(seen.at !== null, `${label} was not live ${readyTimeoutMs / 1000} s after join`, "data-saver");
}

/** Every received byte and decoded frame on the page, per remote track and for the whole transport, with whose track it is. */
function readCounters() {
  const owners = new Map(window.proofClient.getSnapshot().media.remote.map((media) => [media.track.id, `${media.participantId}:${media.source}`]));
  return Promise.all(
    (window.proofConnections ?? [])
      .filter((peer) => peer.connectionState !== "closed")
      .map(async (peer) => {
        const rows = [];
        (await peer.getStats()).forEach((row) => {
          if (row.type === "transport") rows.push({ type: "transport", bytes: row.bytesReceived ?? 0 });
          if (row.type === "inbound-rtp") rows.push({ type: row.kind, owner: owners.get(row.trackIdentifier) ?? row.trackIdentifier, bytes: (row.bytesReceived ?? 0) + (row.headerBytesReceived ?? 0), frames: row.framesDecoded ?? 0, height: row.frameHeight ?? null, rid: row.rid ?? null });
        });
        return rows;
      }),
  ).then((peers) => ({ at: performance.now(), rows: peers.flat() }));
}

/** kbps between two readings: the whole transport (media, padding, RTCP), all video, all audio, and each camera's rate and picture. */
function windowOf(before, after) {
  const seconds = (after.at - before.at) / 1000;
  const sum = (reading, type) => reading.rows.filter((row) => row.type === type).reduce((total, row) => total + row.bytes, 0);
  const kbps = (bytes) => Math.round((bytes * 8) / seconds / 1000);
  const cameras = {};
  for (const row of after.rows.filter((row) => row.type === "video")) {
    const earlier = before.rows.find((candidate) => candidate.type === "video" && candidate.owner === row.owner);
    const fps = Math.round(((row.frames - (earlier?.frames ?? 0)) / seconds) * 10) / 10;
    cameras[row.owner] = { kbps: kbps(row.bytes - (earlier?.bytes ?? 0)), fps, height: fps > 0 ? row.height : null };
  }
  return { seconds: Math.round(seconds * 10) / 10, transport_kbps: kbps(sum(after, "transport") - sum(before, "transport")), video_kbps: kbps(sum(after, "video") - sum(before, "video")), audio_kbps: kbps(sum(after, "audio") - sum(before, "audio")), cameras };
}

/** What B's client hears from each remote microphone, which is what low_video picks its speaker from. */
function readHearing() {
  const remote = window.proofClient.getSnapshot().media.remote;
  const owners = new Map(remote.map((media) => [media.track.id, media.participantId]));
  return Promise.all(
    (window.proofConnections ?? [])
      .filter((peer) => peer.connectionState !== "closed")
      .map(async (peer) => {
        const rows = [];
        (await peer.getStats()).forEach((row) => {
          if (row.type === "inbound-rtp" && row.kind === "audio") rows.push({ owner: owners.get(row.trackIdentifier) ?? null, energy: row.totalAudioEnergy ?? null, duration: row.totalSamplesDuration ?? null, level: row.audioLevel ?? null });
        });
        const sources = peer.getReceivers().flatMap((receiver) => (receiver.track.kind === "audio" ? receiver.getSynchronizationSources().map((source) => ({ owner: owners.get(receiver.track.id) ?? null, level: source.audioLevel ?? null })) : []));
        return { rows, sources };
      }),
  ).then((peers) => ({ stats: peers.flatMap((peer) => peer.rows), sources: peers.flatMap((peer) => peer.sources), held: remote.filter((media) => media.heldForDataSaver).map((media) => `${media.participantId}:${media.source}`) }));
}

async function measure(pages, label) {
  await sleep(settleMs);
  const before = await Promise.all(pages.map((page) => page.evaluate(readCounters)));
  await sleep(windowMs);
  const after = await Promise.all(pages.map((page) => page.evaluate(readCounters)));
  const guests = Object.fromEntries(pages.map((_, index) => [NAMES[index], windowOf(before[index], after[index])]));
  const mode = await pages[B].evaluate(() => window.proofClient.getSnapshot().media.dataSaver);
  const hearing = await pages[B].evaluate(readHearing);
  console.log(`${label}: ${NAMES.map((name) => `${name} ${guests[name].transport_kbps} kbps`).join(", ")}`);
  return { phase: label, b_mode: mode, b_hearing: hearing, guests };
}

async function main() {
  const { values } = parseArgs({ options: { "host-ip": { type: "string" } } });
  check(values["host-ip"], "--host-ip must name the address the Chalk SFU announces", "configuration");
  const { runId, directory } = await startRun();
  let run;
  let ending;
  let failed = false;
  const result = { phases: [] };
  try {
    const config = await loadConfig({ capabilities: false });
    run = await sweptRun(config, directory, runId);
    const receiver = await prepareIntegration(run, false);
    const lab = await startNetlab(run, { hostIp: values["host-ip"], seed: 1 });
    const space = await createSpace(run, undefined, { reuse: false });
    const { path, episode } = await startTrackedEpisode(run, space);
    ending = episodeEnd(run, `${path}/${episode.id}`);
    const { pages } = await launchGuests(run, space, episode, null, receiver.origin, true, 3, { deferJoin: true, encodings: "product", executablePaths: { [B]: lab.launcher } });
    for (const page of pages) await page.evaluate(installLatencyProbe);
    for (const [index, page] of pages.entries()) await joinAndWait(page, { slug: space.slug, api: run.config.api_url, name: `Proof guest ${NAMES[index]}` }, `guest ${NAMES[index]}`);
    result.phases.push(await measure(pages, "baseline"));

    // Loss on B's link only, until B's client offers Data Saver; the offer needs two weak 10 s stats windows in a row.
    const lossFrom = performance.now();
    await lab.shape({ up: { loss: 0.08 }, down: { loss: 0.08 } });
    const offered = await pages[B]
      .waitForFunction(() => window.proofClient.getSnapshot().media.dataSaverSuggested === true, undefined, { timeout: suggestTimeoutMs, polling: 500 })
      .then(() => true)
      .catch(() => false);
    result.suggestion = { offered, after_ms: offered ? Math.round(performance.now() - lossFrom) : null, link: await pages[B].evaluate(() => window.proofClient.getSnapshot().media.link ?? null) };
    await lab.shape({});

    for (const mode of ["low_video", "audio_only", "off"]) {
      await pages[B].evaluate(async (next) => {
        await window.proofClient.media.setDataSaver(next);
        // Data Saver turned B's camera off; turning it back on keeps what A and C receive the same in every phase.
        if (window.proofClient.getSnapshot().media.local.camera.state !== "enabled") await window.proofClient.media.setCameraEnabled(true);
      }, mode);
      result.phases.push(await measure(pages, mode));
    }
  } catch (error) {
    failed = true;
    result.error = errorEvidence(error);
    publicFailure("data-saver", error);
  } finally {
    await ending?.end().catch((error) => console.warn(`end Episode: ${error instanceof Error ? error.message : String(error)}`));
    // Cleanup also closes the browsers and netlab, the run's resources.
    if (run) await cleanupRun(run).catch((error) => ((failed = true), publicFailure("data-saver cleanup", error)));
  }
  await save(`${directory}/data-saver.json`, result);
  console.log(JSON.stringify(result, null, 1));
  console.log(`Private evidence: ${directory}`);
  if (failed) process.exitCode = 1;
}

await main();
