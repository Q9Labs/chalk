// Whether the finished Recording of a held call has a hole in its sound. Each guest publishes its own steady tone for the whole call
// (audio-decode.mjs), so a stretch without a guest's tone is sound that was said in the call and is missing from the Recording.
import { toneHz } from "./audio-decode.mjs";
import { command } from "./runtime.mjs";

const rate = 8_000;
const windowSeconds = 0.05;
// Joining and leaving the call sit at the two ends of the Recording, where a missing tone is no loss.
const edgeSeconds = 3;
// The tones are published at an amplitude of 0.15, and the Recording's mix may turn them down.
const heardAmplitude = 0.01;
/** The longest hole in one guest's sound that a release may leave in the Recording. */
export const recordingGapBoundMs = 1_000;

/** The amplitude of one frequency in one window (Goertzel). */
function amplitude(samples, from, length, hz) {
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / rate);
  let previous = 0;
  let beforeThat = 0;
  for (let index = from; index < from + length; index++) {
    const value = samples[index] + coefficient * previous - beforeThat;
    beforeThat = previous;
    previous = value;
  }
  return (2 * Math.sqrt(Math.max(0, previous ** 2 + beforeThat ** 2 - coefficient * previous * beforeThat))) / length;
}

/** The longest stretch without each guest's tone, from mono samples at 8 kHz. */
export function toneGaps(samples, guestCount) {
  const length = rate * windowSeconds;
  const first = edgeSeconds / windowSeconds;
  const last = Math.floor(samples.length / length) - first;
  return Array.from({ length: guestCount }, (_, guest) => {
    let run = 0;
    let worst = { windows: 0, endedAt: 0 };
    for (let index = first; index < last; index++) {
      run = amplitude(samples, index * length, length, toneHz(guest)) >= heardAmplitude ? 0 : run + 1;
      if (run > worst.windows) worst = { windows: run, endedAt: index + 1 };
    }
    return { guest: guest + 1, longestMs: Math.round(worst.windows * windowSeconds * 1000), atSeconds: Math.round((worst.endedAt - worst.windows) * windowSeconds) };
  });
}

/** What the Recording lost, as failures: a hole in a guest's sound, or less than the seconds that were held. */
export function recordingSoundFailures(samples, guestCount, heldSeconds) {
  const seconds = samples.length / rate;
  const failures = toneGaps(samples, guestCount)
    .filter(({ longestMs }) => longestMs >= recordingGapBoundMs)
    .map(({ guest, longestMs, atSeconds }) => `the Recording misses guest ${guest} for ${longestMs} ms from second ${atSeconds}`);
  if (seconds < heldSeconds) failures.push(`the Recording is ${Math.round(seconds)} s long, shorter than the ${Math.round(heldSeconds)} s it was held`);
  return failures;
}

export async function recordingSamples(file) {
  const pcm = await command("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "f32le", "pipe:1"], { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
  return new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length - (pcm.length % 4)));
}
