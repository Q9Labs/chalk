import { open } from "node:fs/promises";
import type { DecodedMediaIndexV1 } from "../decoded-media.js";

// A Recording's timeline does not say who is talking, so the compositor listens
// to each person's own microphone track.

/** One person's loudness, a value for every WINDOW_MS from the start of the Recording. */
export interface VoiceTrack {
  readonly participantId: string;
  readonly decibels: Float32Array;
}

export interface SpeechInterval {
  readonly participantId: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface Speech {
  /** When each person is heard, for the band around their tile. */
  readonly speaking: readonly SpeechInterval[];
  /** Who holds the floor from each moment on: only people who talk for a while. */
  readonly turns: readonly SpeechInterval[];
}

export const WINDOW_MS = 100;
const SILENCE_DB = -100;
const QUIETEST_VOICE_DB = -50;
const LOUDEST_THRESHOLD_DB = -36;
const VOICE_ABOVE_ROOM_DB = 12;
/** Someone much quieter than the loudest person is their echo or the room, not a second voice. */
const ECHO_DB = 15;
/** Pauses shorter than this belong to the sentence around them. */
const PAUSE_MS = 800;
const SHORTEST_SOUND_MS = 300;
const SHORTEST_TURN_MS = 2_000;
/** Every eighth sample still catches a voice at 48 kHz and reads a class in seconds. */
const SAMPLE_STEP = 8;

export async function readVoiceTracks(media: DecodedMediaIndexV1, pathFor: (sourceId: string) => string): Promise<readonly VoiceTrack[]> {
  const byParticipant = new Map<string, Float32Array>();
  for (const source of media.sources) {
    if (source.kind !== "microphone") continue;
    let track = byParticipant.get(source.participantId);
    if (track === undefined) {
      track = new Float32Array(Math.ceil(media.clock.durationMs / WINDOW_MS)).fill(SILENCE_DB);
      byParticipant.set(source.participantId, track);
    }
    await measureWav(pathFor(source.sourceId), (source.sampleRateHz * WINDOW_MS) / 1_000, Math.round(source.startMs / WINDOW_MS), track);
  }
  return [...byParticipant].map(([participantId, decibels]) => ({ participantId, decibels }));
}

/** Writes the loudness of each window of a mono 16-bit WAV into `track`, from `firstWindow` on. */
async function measureWav(path: string, windowSamples: number, firstWindow: number, track: Float32Array): Promise<void> {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(4_096);
    const { bytesRead: headerBytes } = await file.read(header, 0, header.length, 0);
    const marker = header.subarray(0, headerBytes).indexOf("data", 12, "latin1");
    if (marker < 0) throw new TypeError("decoded microphone has no audio data");
    const windowBytes = windowSamples * 2;
    const chunk = Buffer.alloc(windowBytes * 100);
    let position = marker + 8;
    for (let window = firstWindow; window < track.length; ) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (bytesRead < 2) return;
      position += bytesRead;
      for (let offset = 0; offset < bytesRead && window < track.length; offset += windowBytes, window += 1) {
        track[window] = Math.max(track[window]!, loudness(chunk.subarray(offset, Math.min(bytesRead, offset + windowBytes))));
      }
    }
  } finally {
    await file.close();
  }
}

function loudness(pcm: Buffer): number {
  let total = 0;
  let count = 0;
  for (let offset = 0; offset + 1 < pcm.length; offset += SAMPLE_STEP * 2) {
    const sample = pcm.readInt16LE(offset) / 32_768;
    total += sample * sample;
    count += 1;
  }
  return total === 0 ? SILENCE_DB : Math.max(SILENCE_DB, 10 * Math.log10(total / count));
}

export function detectSpeech(tracks: readonly VoiceTrack[]): Speech {
  const thresholds = tracks.map(({ decibels }) => voiceThreshold(decibels));
  const windows = Math.max(0, ...tracks.map(({ decibels }) => decibels.length));
  const heard = tracks.map(() => new Uint8Array(windows));
  const leading = tracks.map(() => new Uint8Array(windows));
  for (let window = 0; window < windows; window += 1) {
    let loudest = -1;
    let loudestDb = SILENCE_DB;
    for (const [index, { decibels }] of tracks.entries()) {
      const level = decibels[window]!;
      if (level > thresholds[index]! && level > loudestDb) [loudest, loudestDb] = [index, level];
    }
    if (loudest < 0) continue;
    leading[loudest]![window] = 1;
    for (const [index, { decibels }] of tracks.entries()) {
      if (decibels[window]! > thresholds[index]! && decibels[window]! > loudestDb - ECHO_DB) heard[index]![window] = 1;
    }
  }
  const intervals = (flags: readonly Uint8Array[], shortestMs: number): SpeechInterval[] => tracks.flatMap(({ participantId }, index) => soundIntervals(flags[index]!, shortestMs).map((interval) => ({ participantId, ...interval }))).sort((left, right) => left.startMs - right.startMs);
  return { speaking: intervals(heard, SHORTEST_SOUND_MS), turns: withoutInterjections(intervals(leading, SHORTEST_TURN_MS)) };
}

/** A voice stands clear of the room it is in, which is what a track holds in its quieter moments. */
function voiceThreshold(decibels: Float32Array): number {
  const audible = decibels.filter((level) => level > SILENCE_DB).sort();
  const room = audible[Math.floor(audible.length * 0.2)] ?? SILENCE_DB;
  return Math.min(LOUDEST_THRESHOLD_DB, Math.max(QUIETEST_VOICE_DB, room + VOICE_ABOVE_ROOM_DB));
}

function soundIntervals(flags: Uint8Array, shortestMs: number): { readonly startMs: number; readonly endMs: number }[] {
  const joined: { startMs: number; endMs: number; soundMs: number }[] = [];
  for (const [window, flag] of flags.entries()) {
    if (flag === 0) continue;
    const startMs = window * WINDOW_MS;
    const previous = joined.at(-1);
    if (previous !== undefined && startMs - previous.endMs <= PAUSE_MS) {
      previous.endMs = startMs + WINDOW_MS;
      previous.soundMs += WINDOW_MS;
    } else joined.push({ startMs, endMs: startMs + WINDOW_MS, soundMs: WINDOW_MS });
  }
  // A turn is mostly sound: a few taps on a desk with pauses between them are not one.
  return joined.filter(({ startMs, endMs, soundMs }) => endMs - startMs >= shortestMs && soundMs * 2 >= endMs - startMs).map(({ startMs, endMs }) => ({ startMs, endMs }));
}

/** Drops a turn that starts and ends inside someone else's, so talking over a teacher does not take the picture from them. */
function withoutInterjections(turns: readonly SpeechInterval[]): readonly SpeechInterval[] {
  const kept: SpeechInterval[] = [];
  let latestEndMs = 0;
  for (const turn of turns) {
    if (turn.endMs > latestEndMs && kept.at(-1)?.participantId !== turn.participantId) kept.push(turn);
    latestEndMs = Math.max(latestEndMs, turn.endMs);
  }
  return kept;
}

export interface SpeechMoment {
  readonly speaking: ReadonlySet<string>;
  /** People who have held the floor so far, the latest first. */
  readonly floor: readonly string[];
}

/** Reads speech forwards only, like the timeline cursor. Before anyone has spoken, the first person who will holds the floor. */
export function createSpeechCursor({ speaking, turns }: Speech): (elapsedMs: number) => SpeechMoment {
  let floor: readonly string[] = turns.slice(0, 1).map((turn) => turn.participantId);
  let nextTurn = 0;
  let nextInterval = 0;
  let heard: Speech["speaking"] = [];
  return (elapsedMs) => {
    for (; turns[nextTurn] !== undefined && turns[nextTurn]!.startMs <= elapsedMs; nextTurn += 1) {
      const { participantId } = turns[nextTurn]!;
      floor = [participantId, ...floor.filter((id) => id !== participantId)];
    }
    for (; speaking[nextInterval] !== undefined && speaking[nextInterval]!.startMs <= elapsedMs; nextInterval += 1) heard = [...heard, speaking[nextInterval]!];
    heard = heard.filter((interval) => interval.endMs > elapsedMs);
    return { speaking: new Set(heard.map((interval) => interval.participantId)), floor };
  };
}
