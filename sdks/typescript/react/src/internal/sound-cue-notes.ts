/**
 * The one definition of Chalk's call sounds. The web player synthesizes these notes live, and
 * `scripts/codegen/mobile-sound-cues.mjs` renders them to the React Native `.wav` assets, so both
 * platforms play the same pitch, envelope and loudness. This file has no imports so the generator
 * can load it with Node's type stripping. Notes are tuples, not objects, because the web call bundle
 * carries this table and positional numbers are its smallest form.
 */
export type SoundCue = "join" | "leave" | "message" | "hand-raise" | "reaction" | "knock" | "mute" | "unmute" | "recording" | "error";

/**
 * A tone ramps linearly from silence to `volume` over `TONE_ATTACK_SECONDS`, then decays exponentially to `TONE_FLOOR`
 * at `duration`. `to` glides the pitch exponentially over the note. Times are seconds from the cue's start.
 */
export type ToneNote = readonly [frequency: number, offset: number, duration: number, volume?: number, wave?: "sine" | "triangle", to?: number];
/** A thud is the noise half of a knock: decaying low-passed noise. The knock's low tone is its own note. */
export type ThudNote = readonly [offset: number];
export type SoundCueNote = ToneNote | ThudNote;

export const TONE_VOLUME = 0.07;
export const TONE_ATTACK_SECONDS = 0.012;
export const TONE_FLOOR = 0.0001;
/** Oscillators run this long past the note so the decay never clicks off. */
export const TONE_TAIL_SECONDS = 0.05;
export const THUD_SECONDS = 0.07;
export const THUD_DECAY_POWER = 4;
export const THUD_LOWPASS_HZ = 700;
export const THUD_GAIN = 0.45;

export const SOUND_CUE_NOTES: { readonly [Cue in SoundCue]: readonly SoundCueNote[] } = {
  join: [
    [659, 0, 0.16, 0.04],
    [988, 0.08, 0.22, 0.03],
  ],
  leave: [
    [784, 0, 0.2],
    [523, 0.1, 0.3, 0.06],
  ],
  knock: [[0], [140, 0, 0.12, 0.1], [0.17], [140, 0.17, 0.12, 0.1]],
  message: [[1175, 0, 0.16, 0.05, "triangle"]],
  "hand-raise": [
    [1319, 0, 0.32, 0.045],
    [1760, 0.07, 0.4, 0.035],
  ],
  mute: [[560, 0, 0.07, 0.06, "triangle", 380]],
  unmute: [[420, 0, 0.07, 0.06, "triangle", 640]],
  recording: [
    [587, 0, 0.14],
    [587, 0.18, 0.14],
    [880, 0.36, 0.32, 0.06],
  ],
  error: [
    [392, 0, 0.16, 0.05, "triangle"],
    [311, 0.13, 0.24, 0.05, "triangle"],
  ],
  reaction: [[880, 0, 0.12, 0.035, "triangle"]],
};
