/**
 * The real-browser noise suppression proof (`noise-suppression.test.ts`) drives this page from a production build. It
 * captures through the SDK's own capture boundary with the app's own asset URLs, and records the raw
 * microphone and what the SDK hands to the sender side by side.
 */
import "../lib/noise-suppression";
import { getNoiseSuppression, setNoiseSuppression, type NoiseSuppressionState } from "@q9labsai/chalk-client";
import { createBrowserMediaDevices } from "../../../../sdks/typescript/client/src/connection/media-devices";
import { createDeviceCapability } from "../../../../sdks/typescript/client/src/device-tier/device-tier";
import { peekDeviceCapability, setDeviceCapability } from "../../../../sdks/typescript/client/src/device-tier/shared";
import { audioState, level, recorder, series, sleep, syntheticMicrophone, type Level } from "./noise-suppression-audio";

/** `device` captures the browser's microphone (Chromium plays a WAV file as one). `synthetic` plays `wavUrl` through a page AudioContext as the microphone, in any engine. */
export type ProofInput = { readonly input: "device" | "synthetic"; readonly wavUrl?: string; readonly audio?: MediaTrackConstraints };
export type Measurement = {
  readonly state: NoiseSuppressionState;
  /** Whether the SDK replaced the raw microphone with the processed track. */
  readonly processed: boolean;
  readonly settings: Pick<MediaTrackSettings, "noiseSuppression" | "autoGainControl" | "echoCancellation">;
  readonly raw: Level;
  readonly output: Level;
  /** Output RMS per half second, to show the level holding steady. */
  readonly outputSeries: readonly number[];
  readonly rawSeries: readonly number[];
};
type DowngradeMeasurement = {
  readonly before: NoiseSuppressionState;
  readonly after: NoiseSuppressionState;
  readonly settingsBefore: Measurement["settings"];
  readonly settingsAfter: Measurement["settings"];
  /** Output RMS per 100 ms block across the downgrade. */
  readonly output: readonly number[];
  readonly downgradedAtBlock: number;
  readonly sameTrack: boolean;
};
export type CallMeasurement = {
  readonly engines: readonly NoiseSuppressionState["engine"][];
  readonly settings: readonly string[];
  /** Received RMS per 100 ms block, across the whole call including the microphone switch. */
  readonly received: readonly number[];
  readonly switchedAtBlock: number;
  readonly outboundPackets: number;
  readonly firstTrackEnded: boolean;
};

// The proof measures audio, not the tier classifier: a loaded test machine benchmarks as `low`, or overruns, and keeps the
// browser's suppressor. So the page is a fixed `medium` device whose load reports are dropped. The downgrade case drives the
// watchdog itself, through its thermal path.
const capability = createDeviceCapability({ hints: { cores: 4, memoryGb: 8, mobile: false, wasmSimd: true }, appVersion: "noise-suppression-proof" });
setDeviceCapability({ ...capability, reportLoad: () => {} });

const pick = (settings: MediaTrackSettings): Measurement["settings"] => ({ noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGainControl, echoCancellation: settings.echoCancellation });

/** The SDK's capture boundary, with the raw microphone it was given kept for comparison. */
async function capture(options: ProofInput) {
  let raw: MediaStreamTrack | undefined;
  const devices = navigator.mediaDevices;
  const media = {
    getUserMedia: async (constraints?: MediaStreamConstraints) => {
      const stream = options.input === "synthetic" ? await syntheticMicrophone(options.wavUrl ?? "") : await devices.getUserMedia(constraints);
      raw = stream.getAudioTracks()[0];
      return stream;
    },
    enumerateDevices: () => devices.enumerateDevices(),
  } as MediaDevices;
  const stream = await createBrowserMediaDevices(media, undefined).getUserMedia({ audio: options.audio ?? true });
  const output = stream.getAudioTracks()[0];
  if (!raw || !output) throw new Error("Capture returned no microphone");
  return { raw, output };
}

async function measure(options: ProofInput & { readonly suppression: boolean; readonly warmupSeconds: number; readonly seconds: number }): Promise<Measurement> {
  await setNoiseSuppression(options.suppression);
  const { raw, output } = await capture(options);
  const tape = await recorder([raw, output]);
  try {
    await sleep(options.warmupSeconds * 1000);
    tape.start();
    await sleep(options.seconds * 1000);
    const [rawBlocks = [], outputBlocks = []] = tape.blocks;
    const settings = output.getSettings();
    return {
      state: getNoiseSuppression(),
      processed: output !== raw,
      settings: pick(settings),
      raw: level(rawBlocks),
      output: level(outputBlocks),
      rawSeries: series(rawBlocks, 188),
      outputSeries: series(outputBlocks, 188),
    };
  } finally {
    await tape.stop();
    output.stop();
  }
}

/** Drops the device to the `low` tier mid-capture through the real watchdog (two thermal steps), so the browser's suppressor must take over under the same sent track. */
async function downgrade(options: ProofInput & { readonly seconds: number }): Promise<DowngradeMeasurement> {
  await setNoiseSuppression(true);
  const { output } = await capture(options);
  const tape = await recorder([output]);
  try {
    tape.start();
    await sleep(options.seconds * 1000);
    const before = getNoiseSuppression();
    const settingsBefore = pick(output.getSettings());
    const downgradedAtBlock = Math.floor((tape.blocks[0]?.length ?? 0) / 38);
    const capability = peekDeviceCapability();
    capability?.reportThermal("serious");
    capability?.reportThermal("critical");
    await sleep(options.seconds * 1000);
    return { before, after: getNoiseSuppression(), settingsBefore, settingsAfter: pick(output.getSettings()), output: series(tape.blocks[0] ?? [], 38), downgradedAtBlock, sameTrack: output.readyState === "live" };
  } finally {
    await tape.stop();
    output.stop();
  }
}

/** Two RTCPeerConnections in this page: the processed microphone is sent, the receiver's decoded audio is recorded. */
async function connect(track: MediaStreamTrack) {
  const sending = new RTCPeerConnection();
  const receiving = new RTCPeerConnection();
  sending.onicecandidate = (event) => void (event.candidate && receiving.addIceCandidate(event.candidate));
  receiving.onicecandidate = (event) => void (event.candidate && sending.addIceCandidate(event.candidate));
  const remote = new Promise<MediaStreamTrack>((resolve) => (receiving.ontrack = (event) => resolve(event.track)));
  const sender = sending.addTrack(track, new MediaStream([track]));
  await sending.setLocalDescription();
  await receiving.setRemoteDescription(sending.localDescription!);
  await receiving.setLocalDescription();
  await sending.setRemoteDescription(receiving.localDescription!);
  const received = await remote;
  // Chromium decodes received audio only while an element plays it.
  const element = new Audio();
  element.muted = true;
  element.srcObject = new MediaStream([received]);
  await element.play().catch(() => {});
  return {
    sender,
    received,
    outboundPackets: async () => {
      let packets = 0;
      (await sending.getStats()).forEach((row: { type?: string; kind?: string; packetsSent?: number }) => {
        if (row.type === "outbound-rtp" && row.kind === "audio") packets += row.packetsSent ?? 0;
      });
      return packets;
    },
    close: () => {
      element.srcObject = null;
      sending.close();
      receiving.close();
    },
  };
}

/** A call that switches microphone halfway, the way the SDK does: stop the old capture, capture again, replace the sent track. */
async function call(options: ProofInput & { readonly secondInput: ProofInput; readonly secondsPerMicrophone: number }): Promise<CallMeasurement> {
  await setNoiseSuppression(true);
  const first = await capture(options);
  const engines = [getNoiseSuppression().engine];
  const settings = [JSON.stringify(first.output.getSettings())];
  const peer = await connect(first.output);
  const tape = await recorder([peer.received]);
  try {
    tape.start();
    await sleep(options.secondsPerMicrophone * 1000);
    first.output.stop();
    const firstTrackEnded = first.raw.readyState === "ended" && first.output.readyState === "ended";
    const second = await capture(options.secondInput);
    engines.push(getNoiseSuppression().engine);
    settings.push(JSON.stringify(second.output.getSettings()));
    const switchedAtBlock = Math.floor((tape.blocks[0]?.length ?? 0) / 38);
    await peer.sender.replaceTrack(second.output);
    await sleep(options.secondsPerMicrophone * 1000);
    const received = series(tape.blocks[0] ?? [], 38);
    second.output.stop();
    return { engines, settings, received, switchedAtBlock, outboundPackets: await peer.outboundPackets(), firstTrackEnded };
  } finally {
    await tape.stop();
    peer.close();
  }
}

/** The device microphone through the capture boundary, for a browser that cannot run Web Audio: it must come back raw and live. */
async function fallback() {
  await setNoiseSuppression(true);
  const { raw, output } = await capture({ input: "device" });
  const result = { engine: getNoiseSuppression().engine, processed: output !== raw, live: output.readyState === "live" };
  output.stop();
  return result;
}

declare global {
  interface Window {
    noiseSuppressionProof: {
      readonly measure: typeof measure;
      readonly call: typeof call;
      readonly downgrade: typeof downgrade;
      readonly audioState: typeof audioState;
      readonly fallback: typeof fallback;
      readonly state: typeof getNoiseSuppression;
      readonly devices: () => Promise<{ deviceId: string; label: string }[]>;
    };
  }
}

window.noiseSuppressionProof = {
  measure,
  call,
  downgrade,
  audioState,
  fallback,
  state: getNoiseSuppression,
  devices: async () => (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput").map(({ deviceId, label }) => ({ deviceId, label })),
};
document.body.dataset.ready = "true";
