/**
 * The one definition of Chalk's call sounds. The web player synthesizes these notes live, and
 * `scripts/codegen/mobile-sound-cues.mjs` renders them to the React Native `.wav` assets, so both
 * platforms play the same pitch, envelope and loudness. This file has no imports so the generator
 * can load it with Node's type stripping.
 */
export type SoundCue = "join" | "leave" | "message" | "hand-raise" | "reaction" | "knock" | "mute" | "unmute" | "recording" | "error";

/**
 * A tone ramps linearly from silence to `volume` over `TONE_ATTACK_SECONDS`, then decays
 * exponentially to `TONE_FLOOR` at `duration`. `to` glides the pitch exponentially over the note.
 * A thud is a knock: decaying low-passed noise plus a low sine tone.
 */
export type SoundCueNote = { readonly kind: "tone"; readonly offset: number; readonly frequency: number; readonly duration: number; readonly volume: number; readonly wave: "sine" | "triangle"; readonly to?: number } | { readonly kind: "thud"; readonly offset: number };

export const TONE_ATTACK_SECONDS = 0.012;
export const TONE_FLOOR = 0.0001;
/** Oscillators run this long past the note so the decay never clicks off. */
export const TONE_TAIL_SECONDS = 0.05;
export const THUD = { noiseSeconds: 0.07, noiseDecayPower: 4, lowpassHz: 700, noiseGain: 0.45, tone: { frequency: 140, duration: 0.12, volume: 0.1 } } as const;

const tone = (frequency: number, offset: number, duration: number, volume = 0.07, wave: "sine" | "triangle" = "sine", to?: number): SoundCueNote => (to === undefined ? { kind: "tone", offset, frequency, duration, volume, wave } : { kind: "tone", offset, frequency, duration, volume, wave, to });
const thud = (offset: number): SoundCueNote => ({ kind: "thud", offset });

export const SOUND_CUE_NOTES: { readonly [Cue in SoundCue]: readonly SoundCueNote[] } = {
  join: [tone(659, 0, 0.16, 0.04), tone(988, 0.08, 0.22, 0.03)],
  leave: [tone(784, 0, 0.2), tone(523, 0.1, 0.3, 0.06)],
  knock: [thud(0), thud(0.17)],
  message: [tone(1175, 0, 0.16, 0.05, "triangle")],
  "hand-raise": [tone(1319, 0, 0.32, 0.045), tone(1760, 0.07, 0.4, 0.035)],
  mute: [tone(560, 0, 0.07, 0.06, "triangle", 380)],
  unmute: [tone(420, 0, 0.07, 0.06, "triangle", 640)],
  recording: [tone(587, 0, 0.14), tone(587, 0.18, 0.14), tone(880, 0.36, 0.32, 0.06)],
  error: [tone(392, 0, 0.16, 0.05, "triangle"), tone(311, 0.13, 0.24, 0.05, "triangle")],
  reaction: [tone(880, 0, 0.12, 0.035, "triangle")],
};
