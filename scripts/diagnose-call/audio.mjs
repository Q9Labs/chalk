// @ts-check
/**
 * `audio_silent` (broken): a viewer whose audio packets kept arriving but who heard nothing, from each call_stats sample's `tracks`
 * (what every received track got in the window: packets, and for audio the decoded `audio_energy` and the element's `playout`).
 * `recv_bitrate_kbps` sums audio and video, so a viewer whose video flows reads as receiving even when every audio track is silent.
 *
 * Two shapes, each held for a run of samples:
 * - the audio element was not playing (`paused` or `no_element`) while audio packets arrived, for `silence_ms` or longer: the bytes
 *   reached the browser and were never played;
 * - every audio track decoded to zero energy while its packets arrived and video flowed, for AUDIO_SILENT_MS or longer. A person who
 *   is unmuted but not speaking also decodes near zero, so only a long run with video flowing counts, and the finding says the
 *   publisher's input may be the silent end.
 */
import { runsOf } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { attr } from "./rows.mjs";

/** A run of zero-energy audio this long, with video flowing, is not a pause in the conversation. */
const AUDIO_SILENT_MS = 120_000;
const NOT_PLAYING = new Set(["paused", "no_element"]);

/** @typedef {{ mid?: string, kind?: string, packets?: number, lost?: number, audio_energy?: number, playout?: string }} Track */

/** The tracks a call_stats row names; an export can hand them over as JSON text. @param {any} row @returns {Track[]} */
function tracksOf(row) {
  const tracks = attr(row, "tracks");
  if (Array.isArray(tracks)) return tracks;
  if (typeof tracks !== "string") return [];
  try {
    const parsed = JSON.parse(tracks);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const flowing = (/** @type {Track} */ track) => Number(track.packets ?? 0) > 0;
const audio = (/** @type {any} */ row) => tracksOf(row).filter((track) => track.kind === "audio" && flowing(track));

/** The audio element did not play while audio packets arrived. @param {any} row */
const unplayed = (row) => {
  const tracks = audio(row);
  return tracks.length > 0 && tracks.every((track) => NOT_PLAYING.has(String(track.playout)));
};

/** Every arriving audio track decoded to zero energy while video flowed. @param {any} row */
const zeroEnergy = (row) => {
  const tracks = audio(row);
  return tracks.length > 0 && tracks.every((track) => track.audio_energy === 0) && tracksOf(row).some((track) => track.kind === "video" && flowing(track));
};

/**
 * @param {{ samples: any[] }} call
 * @param {{ silence_ms: number }} thresholds
 */
export function audioSilence(call, thresholds) {
  const shapes = [
    { match: unplayed, minimum: thresholds.silence_ms, text: "the browser did not play the audio it received (the audio element was paused or missing)", side: "client" },
    { match: zeroEnergy, minimum: AUDIO_SILENT_MS, text: "every audio track it received decoded to silence while its packets kept arriving and video flowed; the publisher's input may be the silent end", side: "unknown" },
  ];
  return shapes.flatMap((shape) =>
    runsOf(call.samples, shape.match)
      .filter((run) => run.to - run.from >= shape.minimum)
      .map((run) =>
        finding(
          "audio_silent",
          run.participant,
          run.from,
          run.to,
          `heard nothing for ${Math.round((run.to - run.from) / 1000)} s while audio packets kept arriving`,
          cause(shape.text, "receiving", shape.side),
          run.samples.map((/** @type {any} */ sample) => sample.row),
        ),
      ),
  );
}
