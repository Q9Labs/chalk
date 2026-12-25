/**
 * `faint_voice` (degraded): a Participant who spoke for a minute or more and stayed far below a normal voice, so the others got the
 * sound and could hardly hear it. Packets, loss and playout all look healthy in such a call.
 *
 * The witness is `voice_dbov` in the node's `sfu.media.ingress` rows: the average loudness of the voice packets since the row before,
 * from the level every sender writes on its own packets. The node leaves it out when there was less than a second of voice, so a
 * microphone that is on in silence has none. A listener's `audio_energy` follows peaks and reads about 12 dB higher for the same speech.
 */
import { finding, cause } from "./finding.mjs";
import { mediaOf } from "./quality.mjs";
import { number } from "./rows.mjs";

/** A normal voice arrives at about -23 dBov. */
const FAINT_DBOV = -37;
/** This many of the node's 10 s rows with voice in them are enough speech to judge. */
const SPOKEN_ROWS = 6;

/** The level a quarter of the rows are louder than: a person who leans back for a while, or has a noisy room, is judged by the voice. */
const loudness = (levels) => levels.toSorted((a, b) => a - b)[Math.floor(levels.length * 0.75)];

/** @param {any} call */
export function faintVoice(call) {
  const spoke = mediaOf(call)
    .ingress.filter((track) => track.source === "microphone")
    .flatMap((track) => track.rows.map((row) => ({ participant: track.participant, row, level: number(row, "voice_dbov") })))
    .filter(({ level }) => level !== undefined);
  return [...Map.groupBy(spoke, ({ participant }) => participant)].flatMap(([participant, heard]) => {
    const level = loudness(heard.map((one) => one.level));
    if (heard.length < SPOKEN_ROWS || level >= FAINT_DBOV) return [];
    const rows = heard.map(({ row }) => row).toSorted((a, b) => a.time - b.time);
    const why = cause(`the microphone's own packets say ${Math.round(level)} dBov, where a normal voice is about -23: the device sent the voice that quietly`, "publishing", "client");
    return [finding("faint_voice", participant, rows[0].time, rows.at(-1).time, `spoke very faintly in ${heard.length} of the node's 10 s rows, so the others could hardly hear them`, why, rows)];
  });
}
