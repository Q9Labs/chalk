/** Web Audio helpers for the noise suppression proof page: a page-made microphone, a multi-track recorder and level readings. */
export type Level = { readonly rms: number; readonly peak: number; readonly clipped: number };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const RECORDER = `registerProcessor("proof-recorder", class extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.port.onmessage = (event) => { this.on = event.data; }; }
  process(inputs) {
    if (this.on) this.port.postMessage(inputs.map((input) => (input[0] ? input[0].slice() : new Float32Array(128))));
    return true;
  }
});`;

export const level = (blocks: readonly Float32Array[]): Level => {
  let sum = 0;
  let count = 0;
  let peak = 0;
  let clipped = 0;
  for (const block of blocks)
    for (const sample of block) {
      sum += sample * sample;
      count++;
      const magnitude = Math.abs(sample);
      peak = Math.max(peak, magnitude);
      if (magnitude >= 0.999) clipped++;
    }
  return { rms: Math.sqrt(sum / Math.max(1, count)), peak, clipped };
};

export function series(blocks: readonly Float32Array[], perPoint: number): number[] {
  const points: number[] = [];
  for (let start = 0; start + perPoint <= blocks.length; start += perPoint) points.push(level(blocks.slice(start, start + perPoint)).rms);
  return points;
}

/** Records several tracks in one AudioContext, so every track's window covers the same moments. */
export async function recorder(tracks: readonly MediaStreamTrack[]) {
  const context = new AudioContext({ sampleRate: 48_000 });
  await context.resume();
  await context.audioWorklet.addModule(URL.createObjectURL(new Blob([RECORDER], { type: "text/javascript" })));
  const node = new AudioWorkletNode(context, "proof-recorder", { numberOfInputs: tracks.length, numberOfOutputs: 1 });
  const sources = tracks.map((track, index) => {
    const source = context.createMediaStreamSource(new MediaStream([track]));
    source.connect(node, 0, index);
    return source;
  });
  const silent = context.createGain();
  silent.gain.value = 0;
  node.connect(silent).connect(context.destination);
  const blocks: Float32Array[][] = tracks.map(() => []);
  node.port.onmessage = (event: MessageEvent<Float32Array[]>) => event.data.forEach((block, index) => blocks[index]?.push(block));
  return {
    blocks,
    start: () => node.port.postMessage(true),
    stop: async () => {
      node.port.postMessage(false);
      for (const source of sources) source.disconnect();
      node.disconnect();
      await context.close();
    },
  };
}

/** A looping WAV played as a microphone track, for engines whose fake capture device cannot play a file. */
export async function syntheticMicrophone(wavUrl: string): Promise<MediaStream> {
  const context = new AudioContext({ sampleRate: 48_000 });
  await context.resume();
  // The proof writes 16-bit mono PCM at 48 kHz. Reading it here avoids decodeAudioData, which never settles in Playwright's Firefox.
  const pcm = new DataView(await (await fetch(wavUrl)).arrayBuffer(), 44);
  const buffer = context.createBuffer(1, pcm.byteLength / 2, 48_000);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32_768;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  const destination = context.createMediaStreamDestination();
  source.connect(destination);
  source.start();
  const stream = destination.stream;
  const track = stream.getAudioTracks()[0];
  const stop = track?.stop.bind(track);
  if (track && stop)
    track.stop = () => {
      stop();
      source.stop();
      void context.close();
    };
  return stream;
}

/** Whether this browser can run an AudioContext at all, within three seconds. */
export async function audioState(): Promise<AudioContextState> {
  const context = new AudioContext();
  await Promise.race([context.resume(), sleep(3000)]);
  const state = context.state;
  await context.close();
  return state;
}
