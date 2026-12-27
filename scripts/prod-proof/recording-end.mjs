// Does the Recording reach the end of the call? The API gives no start time for a Recording, so its length alone cannot tell. A guest
// holds a tone until the host ends the call, and the Recording must carry that tone for as long as it was held.
import { bounds, markerHz } from "./call-script.mjs";
import { trackSignals } from "./recording-evidence.mjs";
import { measured } from "./runtime.mjs";

const holdMs = 10_000;
const guest = 0;

/** Holds the tone; the host must end the call as soon as this returns. */
export async function holdEndTone(run, page) {
  const startMs = await page.evaluate((hz) => window.proofHoldTone(hz), markerHz[guest]);
  await run.wait(holdMs);
  return { startMs, endMs: Date.now() };
}

/** Where the Recording ends against the end of the call, in ms: negative when it is short, null when it has no such tone. */
export async function proveRecordingEnd(file, held, probe) {
  const tones = (await trackSignals(file)).tones[markerHz[guest]];
  // Speech is never this pure for a whole second.
  const start = tones.find((interval) => interval.end - interval.start >= 1)?.start;
  measured(start !== undefined, `The Recording does not carry the tone held for the last ${holdMs / 1000} s of the call`);
  // Sound and picture must both reach the end.
  const end = Math.min(tones.at(-1).end, Number(probe.streams.find((stream) => stream.codec_type === "video").duration));
  const endsAfterCallMs = Math.round((end - start) * 1000 - (held.endMs - held.startMs));
  // The public log is all a failed daily run leaves.
  console.log(`Recording ends ${endsAfterCallMs} ms after the host ended the call`);
  measured(endsAfterCallMs >= -bounds.shortMs, `The Recording ends ${-endsAfterCallMs} ms before the call, beyond ${bounds.shortMs} ms`);
  return endsAfterCallMs;
}
