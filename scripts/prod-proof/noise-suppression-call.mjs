#!/usr/bin/env node
// GTCRN noise suppression in a live call through the real Chalk SFU. Guest 1's microphone plays speech in fan noise through the
// SDK's own capture boundary with the GTCRN worklet and model configured; guest 2 receives it. Guest 1 turns suppression off and on,
// then switches microphone with the SDK's selectMicrophone, and guest 2's received audio is read from getStats every 100 ms.
//
//   scripts/prod-proof/bad-network-host --scenarios clean        # on a fresh Linux machine: boots the throwaway stack once
//   set -a; . ~/.cache/chalk-bad-network-stack/proof.env; set +a
//   node scripts/prod-proof/noise-suppression-call.mjs
//
// The result is printed and saved to .private/prod-proof/<run>/noise-suppression-call.json. It fails when guest 1 does not run
// GTCRN, when suppression does not lower the received fan, or when guest 2's audio stops for longer than the limits below.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, errorEvidence, loadConfig, publicFailure, save, waitFor } from "./runtime.mjs";
import { cleanupRun, startRun, sweptRun } from "./cleanup.mjs";
import { launchGuests } from "./media.mjs";
import { createSpace, episodeEnd, prepareIntegration } from "./proofs.mjs";
import { startTrackedEpisode } from "./tracked-episode.mjs";
import { speechInFan, wav } from "../../sdks/typescript/client/src/media/noise-suppression/signals.test.helpers.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const client = `${repo}sdks/typescript/client/src/index.ts`;
/** The longest run of 100 ms ticks without a received audio packet, outside and across the microphone switch. */
const MAX_GAP_MS = 300;
const MAX_SWITCH_GAP_MS = 1_500;

/** The worklet as the app ships it (Vite's `?worker&url` build) and the pinned model, inlined so the guest pages need no server. */
async function suppressionAssets() {
  const web = createRequire(`${repo}apps/web/package.json`);
  const { build } = await import(pathToFileURL(web.resolve("vite")).href);
  const entry = "\0noise-suppression-call-entry";
  const worklet = `${repo}sdks/typescript/client/src/media/noise-suppression/worklet.ts?worker&url`;
  const output = await build({
    root: `${repo}apps/web`,
    configFile: false,
    logLevel: "silent",
    plugins: [{ name: "entry", resolveId: (id) => (id === entry ? id : undefined), load: (id) => (id === entry ? `export { default } from ${JSON.stringify(worklet)};` : undefined) }],
    build: { write: false, rolldownOptions: { input: entry } },
  });
  const file = (Array.isArray(output) ? output : [output]).flatMap((result) => result.output).find((item) => item.type === "asset" && /worklet-[\w-]+\.js$/.test(item.fileName));
  check(file, "Vite emitted no noise suppression worklet", "configuration");
  const model = await readFile(createRequire(`${repo}sdks/typescript/client/package.json`).resolve("@sapphi-red/gtcrn-wasm/gtcrn.wasm"));
  const script = typeof file.source === "string" ? file.source : Buffer.from(file.source).toString("utf8");
  return `(() => {
    const model = Uint8Array.from(atob(${JSON.stringify(model.toString("base64"))}), (character) => character.charCodeAt(0));
    window.proofNoiseSuppressionAssets = {
      workletUrl: URL.createObjectURL(new Blob([${JSON.stringify(script)}], { type: "text/javascript" })),
      gtcrnWasmUrl: URL.createObjectURL(new Blob([model], { type: "application/wasm" })),
    };
  })()`;
}

/**
 * Plays each received audio track once in an unmuted element: Chromium fills inbound audioLevel and totalAudioEnergy only
 * while one plays the track, and a second element on the same track doubles the level it reports. Returns how many it added.
 */
async function playReceivedAudio() {
  window.proofPlayed ??= new Set();
  const tracks = window.proofClient
    .getSnapshot()
    .media.remote.map((entry) => entry.track)
    .filter((track) => track.kind === "audio" && !window.proofPlayed.has(track.id));
  for (const track of tracks) {
    window.proofPlayed.add(track.id);
    const audio = document.createElement("audio");
    audio.srcObject = new MediaStream([track]);
    document.body.append(audio);
    await audio.play();
  }
  return tracks.length;
}

/** Guest 2's received audio every 100 ms: packets, concealment, and the level from totalAudioEnergy over totalSamplesDuration. */
function installReceiveMeter() {
  window.proofReceived = [];
  setInterval(async () => {
    const totals = { packets: 0, energy: 0, duration: 0, concealed: 0, samples: 0 };
    for (const connection of window.proofConnections)
      for (const row of (await connection.getStats()).values()) {
        if (row.type !== "inbound-rtp" || row.kind !== "audio") continue;
        totals.packets += row.packetsReceived ?? 0;
        totals.energy += row.totalAudioEnergy ?? 0;
        totals.duration += row.totalSamplesDuration ?? 0;
        totals.concealed += row.concealedSamples ?? 0;
        totals.samples += row.totalSamplesReceived ?? 0;
      }
    window.proofReceived.push({ at: Date.now(), ...totals });
  }, 100);
}

function ticks(samples) {
  return samples.slice(1).map((sample, index) => {
    const before = samples[index];
    const duration = sample.duration - before.duration;
    return {
      at: sample.at,
      packets: sample.packets - before.packets,
      level: duration > 0 ? Math.sqrt(Math.max(0, sample.energy - before.energy) / duration) : 0,
      concealed: sample.concealed - before.concealed,
      samples: sample.samples - before.samples,
    };
  });
}

function phase(all, from, to) {
  const inside = all.filter((tick) => tick.at > from && tick.at <= to);
  const levels = inside.map((tick) => tick.level).sort((a, b) => a - b);
  let gap = 0;
  let longest = 0;
  for (const tick of inside) {
    gap = tick.packets === 0 ? gap + 100 : 0;
    longest = Math.max(longest, gap);
  }
  const samples = inside.reduce((sum, tick) => sum + tick.samples, 0);
  return {
    ticks: inside.length,
    median_level: levels[Math.floor(levels.length / 2)] ?? 0,
    min_level: levels[0] ?? 0,
    longest_gap_ms: longest,
    concealed_ratio: samples ? inside.reduce((sum, tick) => sum + tick.concealed, 0) / samples : 0,
  };
}

const db = (ratio) => Math.round(20 * Math.log10(ratio) * 10) / 10;

async function main() {
  const { runId, directory } = await startRun();
  const entry = `${directory}/noise-suppression-entry.mjs`;
  await writeFile(
    entry,
    `import { configureNoiseSuppression, getNoiseSuppression, setNoiseSuppression } from ${JSON.stringify(client)};
export * from ${JSON.stringify(client)};
configureNoiseSuppression(window.proofNoiseSuppressionAssets);
window.proofNoiseSuppression = { get: getNoiseSuppression, set: setNoiseSuppression };
`,
  );
  const { noisy } = speechInFan(4, 5);
  const voice = Buffer.from(wav(noisy)).toString("base64");
  let run;
  let failed = false;
  let result;
  try {
    run = await sweptRun(await loadConfig({ capabilities: false }), directory, runId);
    const receiver = await prepareIntegration(run, false);
    const space = await createSpace(run, undefined, { reuse: false });
    const { path, episode } = await startTrackedEpisode(run, space);
    const ending = episodeEnd(run, `${path}/${episode.id}`);
    try {
      // Both guests play the same speech in fan, guest 2 at a tenth of guest 1's level (the fixture's default). Only guest 1 is measured.
      const guests = await launchGuests(run, space, episode, voice, receiver.origin, false, 2, { deferJoin: true, pageProbe: await suppressionAssets(), sdkEntry: entry, encodings: "product" });
      const [sender, listener] = guests.pages;
      await listener.evaluate(installReceiveMeter);
      for (const [index, page] of guests.pages.entries()) await page.evaluate(({ slug, api, name }) => window.proofJoin(slug, api, name), { slug: space.slug, api: run.config.api_url, name: `Proof guest ${index + 1}` });
      await waitFor("guest 2 receives guest 1's microphone", () => listener.evaluate(playReceivedAudio), 30_000);
      const engine = () => sender.evaluate(() => window.proofNoiseSuppression.get());
      const marks = { start: Date.now() };
      await sleep(3_000);
      const states = { joined: await engine() };
      check(states.joined.engine === "gtcrn", `Guest 1 runs ${JSON.stringify(states.joined)}, not GTCRN`, "noise-suppression");
      marks.on = Date.now();
      await sleep(6_000);
      await sender.evaluate(() => window.proofNoiseSuppression.set(false));
      states.off = await engine();
      marks.off = Date.now();
      await sleep(4_000);
      await sender.evaluate(() => window.proofNoiseSuppression.set(true));
      states.onAgain = await engine();
      marks.onAgain = Date.now();
      await sleep(4_000);
      const microphones = await sender.evaluate(async () => ({ selected: window.proofClient.getSnapshot().media.selection.microphone ?? null, devices: (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput").map((device) => device.deviceId) }));
      const next = microphones.devices.find((id) => id !== microphones.selected && id !== "default");
      check(next, `No second microphone to switch to: ${JSON.stringify(microphones)}`, "noise-suppression");
      marks.switch = Date.now();
      await sender.evaluate((deviceId) => window.proofClient.media.selectMicrophone(deviceId), next);
      marks.switched = Date.now();
      // A switch may arrive as a new received track, which the app would bind to a new element too.
      const newTracks = await listener.evaluate(playReceivedAudio);
      await sleep(6_000);
      marks.end = Date.now();
      states.switched = await engine();
      const local = await sender.evaluate(() => {
        const snapshot = window.proofClient.getSnapshot();
        return { microphone: snapshot.media.local.microphone.state, selection: snapshot.media.selection.microphone ?? null };
      });
      const all = ticks(await listener.evaluate(() => window.proofReceived));
      const phases = {
        gtcrn: phase(all, marks.on, marks.off),
        off: phase(all, marks.off + 1_000, marks.onAgain),
        gtcrn_again: phase(all, marks.onAgain + 1_000, marks.switch),
        across_switch: phase(all, marks.switch, marks.switched + 1_000),
        after_switch: phase(all, marks.switched + 1_000, marks.end),
      };
      result = { states, local, switched_to: next, switch_ms: marks.switched - marks.switch, received_tracks_added_by_switch: newTracks, phases, received_off_vs_gtcrn_db: db(phases.off.median_level / phases.gtcrn.median_level) };
      check(["off"].includes(states.off.engine) && states.onAgain.engine === "gtcrn" && states.switched.engine === "gtcrn", `Engines ${JSON.stringify(states)}`, "noise-suppression");
      check(local.microphone === "enabled" && local.selection === next, `Guest 1 microphone after the switch: ${JSON.stringify(local)}`, "noise-suppression");
      check(result.received_off_vs_gtcrn_db > 2, `Turning suppression off raised the received level by only ${result.received_off_vs_gtcrn_db} dB`, "noise-suppression");
      for (const name of ["gtcrn", "off", "gtcrn_again", "after_switch"]) check(phases[name].longest_gap_ms <= MAX_GAP_MS && phases[name].min_level > 0, `Guest 2's audio broke during ${name}: ${JSON.stringify(phases[name])}`, "noise-suppression");
      // The switch must not change what guest 2 hears: the same suppressed level as before it.
      check(Math.abs(db(phases.after_switch.median_level / phases.gtcrn_again.median_level)) < 2, `Guest 2's level moved ${db(phases.after_switch.median_level / phases.gtcrn_again.median_level)} dB across the switch`, "noise-suppression");
      check(phases.across_switch.longest_gap_ms <= MAX_SWITCH_GAP_MS, `Guest 2's audio stopped for ${phases.across_switch.longest_gap_ms} ms across the switch`, "noise-suppression");
    } finally {
      await ending.end().catch((error) => console.warn(`end Episode: ${error instanceof Error ? error.message : String(error)}`));
    }
  } catch (error) {
    failed = true;
    result = { ...result, error: errorEvidence(error) };
    publicFailure("noise-suppression-call", error);
  } finally {
    if (run) await cleanupRun(run).catch((error) => ((failed = true), publicFailure("noise-suppression-call cleanup", error)));
  }
  await save(`${directory}/noise-suppression-call.json`, result);
  console.log(JSON.stringify(result, null, 1));
  if (failed) process.exitCode = 1;
}

await main();
