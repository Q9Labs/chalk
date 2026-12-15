/// <reference path="./assets.d.ts" />
import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import error from "./assets/error.wav";
import handRaise from "./assets/hand-raise.wav";
import join from "./assets/join.wav";
import knock from "./assets/knock.wav";
import leave from "./assets/leave.wav";
import message from "./assets/message.wav";
import mute from "./assets/mute.wav";
import reaction from "./assets/reaction.wav";
import recording from "./assets/recording.wav";
import unmute from "./assets/unmute.wav";

/**
 * The call's sounds. `scripts/codegen/mobile-sound-cues.mjs` renders each file by playing the cue
 * through the web player in `sdks/typescript/react/src/internal/sound-cues.ts`, so mobile and web play
 * the same notes at the same level; run `pnpm run regen` after changing a web sound.
 */
const sources = { join, leave, knock, message, hand: handRaise, reaction, mute, unmute, recording, error } as const;

export type SoundName = keyof typeof sources;

const players = new Map<SoundName, AudioPlayer>();

/**
 * Plays one sound when `enabled` (the persisted Sounds setting).
 *
 * Players keep the audio session active: expo-audio otherwise deactivates the shared iOS session
 * after each sound, which would cut the call's audio. This module never calls `setAudioModeAsync`,
 * because on Android that resets the audio mode and turns on the speakerphone mid-call. On iOS the
 * silent switch mutes these sounds only outside a call; during a call WebRTC's play-and-record
 * session plays them regardless.
 */
export function playSound(name: SoundName, enabled: boolean): void {
  if (!enabled) return;
  let player = players.get(name);
  if (!player) {
    player = createAudioPlayer(sources[name], { keepAudioSessionActive: true });
    players.set(name, player);
  }
  void player.seekTo(0);
  player.play();
}

/** Frees the players when the call view goes away. */
export function releaseSounds(): void {
  for (const player of players.values()) player.remove();
  players.clear();
}
