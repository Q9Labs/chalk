import type { AudioContextObservation, SpaceSnapshot } from "@q9labsai/chalk-client";
import { SOUND_CUE_NOTES, THUD, TONE_ATTACK_SECONDS, TONE_FLOOR, TONE_TAIL_SECONDS, type SoundCue } from "./sound-cue-notes";

export type { SoundCue } from "./sound-cue-notes";
/** Cues raised by a snapshot change; the player decides whether they are audible. */
export const SNAPSHOT_SOUND_CUES = ["join", "leave", "message", "hand-raise", "reaction", "knock", "mute", "unmute", "recording"] as const satisfies readonly SoundCue[];

export function idsOf<T>(items: readonly T[], id: (item: T) => string): Set<string> {
  return new Set(items.map(id));
}

/**
 * Cues that a snapshot transition should play for the local participant. Ignores anything the
 * local participant did (own messages, own reactions, own hand) and the initial roster and
 * history load, since those are not events for the person watching.
 */
export function diffSoundCues(previous: SpaceSnapshot, next: SpaceSnapshot): readonly SoundCue[] {
  const cues: SoundCue[] = [];
  const selfId = next.self.participantId;
  const wasLive = previous.connection.status === "live";
  const isLive = next.connection.status === "live";
  if (!isLive) return cues;

  if (wasLive && previous.participants.roster !== next.participants.roster) {
    const before = idsOf(previous.participants.roster, (p) => p.participantId);
    const after = idsOf(next.participants.roster, (p) => p.participantId);
    if ([...after].some((id) => id !== selfId && !before.has(id))) cues.push("join");
    if ([...before].some((id) => id !== selfId && !after.has(id))) cues.push("leave");
    const raisedBefore = new Set(previous.participants.roster.filter((p) => p.handRaised).map((p) => p.participantId));
    if (next.participants.roster.some((p) => p.handRaised && !raisedBefore.has(p.participantId))) cues.push("hand-raise");
  }

  if (previous.chat.status === "ready" && next.chat.status === "ready" && previous.chat.messages !== next.chat.messages) {
    const seen = idsOf(previous.chat.messages, (m) => m.messageId);
    if (next.chat.messages.some((m) => m.participantId !== selfId && !seen.has(m.messageId))) cues.push("message");
  }

  if (wasLive && previous.reactions.active !== next.reactions.active) {
    const seen = idsOf(previous.reactions.active, (r) => r.eventId);
    if (next.reactions.active.some((r) => r.participantId !== selfId && !seen.has(r.eventId))) cues.push("reaction");
  }

  if (wasLive && next.participants.admissionQueue.some((request) => !previous.participants.admissionQueue.some((before) => before.requestId === request.requestId))) cues.push("knock");
  if (wasLive && previous.media.local.microphone.state !== next.media.local.microphone.state) {
    if (next.media.local.microphone.state === "enabled") cues.push("unmute");
    if (next.media.local.microphone.state === "disabled") cues.push("mute");
  }
  if (wasLive && previous.recording.current?.status !== "recording" && next.recording.current?.status === "recording") cues.push("recording");
  return cues;
}

export interface SoundPlayer {
  readonly play: (cue: SoundCue) => void;
  readonly dispose: () => void;
}

export type SoundPlayerOptions = {
  readonly outputDeviceId?: string;
  readonly observeAudioContext?: (context: AudioContext) => AudioContextObservation;
};

/** A player belongs to one mounted call and closes its context on disposal. */
export function createSoundPlayer({ outputDeviceId, observeAudioContext }: SoundPlayerOptions = {}): SoundPlayer {
  let context: AudioContext | null = null;
  let observation: AudioContextObservation | null = null;
  let disposed = false;
  const unlock = () => {
    if (disposed || typeof AudioContext === "undefined") return;
    const created = !context;
    try {
      context ??= new AudioContext();
      if (created) observation = observeAudioContext?.(context) ?? null;
      if (created && outputDeviceId && "setSinkId" in context && typeof context.setSinkId === "function") void Promise.resolve(context.setSinkId(outputDeviceId)).catch(() => undefined);
      if (context.state === "suspended") void context.resume().catch(() => undefined);
    } catch {
      // A blocked or exhausted browser audio context can be retried on the next gesture.
      return;
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("click", unlock, { capture: true });
    window.addEventListener("keydown", unlock, { capture: true });
  }
  // The call view mounts after Join, so that gesture has already reached the page.
  // Initialize now; a later gesture retries browsers that still refuse autoplay.
  unlock();
  const tone = (frequency: number, offset: number, duration: number, volume: number, type: OscillatorType, to?: number) => {
    if (!context || context.state !== "running") return;
    const oscillator = context.createOscillator(),
      gain = context.createGain(),
      time = context.currentTime + offset;
    oscillator.type = type;
    // Chromium starts a delayed oscillator at the default 440 Hz until the scheduled value lands, up to one render quantum later.
    oscillator.frequency.value = frequency;
    oscillator.frequency.setValueAtTime(frequency, time);
    if (to) oscillator.frequency.exponentialRampToValueAtTime(to, time + duration);
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(volume, time + TONE_ATTACK_SECONDS);
    gain.gain.exponentialRampToValueAtTime(TONE_FLOOR, time + duration);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(time);
    oscillator.stop(time + duration + TONE_TAIL_SECONDS);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
    };
  };
  const thud = (offset: number) => {
    if (!context) return;
    const length = Math.round(context.sampleRate * THUD.noiseSeconds),
      buffer = context.createBuffer(1, length, context.sampleRate),
      data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** THUD.noiseDecayPower;
    const source = context.createBufferSource(),
      filter = context.createBiquadFilter(),
      gain = context.createGain();
    source.buffer = buffer;
    filter.type = "lowpass";
    filter.frequency.value = THUD.lowpassHz;
    gain.gain.value = THUD.noiseGain;
    source.connect(filter).connect(gain).connect(context.destination);
    source.start(context.currentTime + offset);
    source.onended = () => {
      source.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
    tone(THUD.tone.frequency, offset, THUD.tone.duration, THUD.tone.volume, "sine");
  };
  return {
    play(cue) {
      if (disposed || !context || context.state !== "running") return;
      try {
        for (const note of SOUND_CUE_NOTES[cue]) {
          if (note.kind === "thud") thud(note.offset);
          else tone(note.frequency, note.offset, note.duration, note.volume, note.wave, note.to);
        }
      } catch {
        // Sound cues must never interrupt the call when browser audio is unavailable.
      }
    },
    dispose() {
      disposed = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("click", unlock, true);
        window.removeEventListener("keydown", unlock, true);
      }
      observation?.detach();
      observation = null;
      if (context) void Promise.resolve(context.close()).catch(() => undefined);
    },
  };
}
