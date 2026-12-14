/**
 * The voice note recorder for "Report a problem".
 *
 * Call safety: the recorder opens its own microphone capture and never touches the call's client, so it cannot
 * unmute the person, change their published track or release the call's microphone. Every track it opens is stopped
 * when the note finishes, is discarded, or the dialog goes away, including a capture whose permission prompt resolves
 * after the person already cancelled.
 */

export const VOICE_NOTE_MAX_MS = 90_000;
/** Bars kept for the live meter and drawn for the finished note. */
export const VOICE_NOTE_BARS = 36;
const AUDIO_BITS_PER_SECOND = 32_000;
const RECORDER_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm"] as const;

export type VoiceNote = {
  readonly file: File;
  readonly url: string;
  readonly durationMs: number;
  /** Loudness from 0 to 1 for each of VOICE_NOTE_BARS slices of the note. */
  readonly peaks: readonly number[];
};

export type VoiceRecorderState =
  | { readonly status: "idle" }
  | { readonly status: "requesting" }
  | { readonly status: "recording"; readonly elapsedMs: number; readonly levels: readonly number[] }
  | { readonly status: "recorded"; readonly note: VoiceNote }
  | { readonly status: "failed"; readonly message: string };

export type VoiceRecorderPlatform = {
  readonly getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  readonly MediaRecorder: typeof MediaRecorder;
  readonly createLevelMeter: (stream: MediaStream) => LevelMeter | undefined;
  readonly now: () => number;
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
  readonly every: (ms: number, tick: () => void) => () => void;
};

export type LevelMeter = { readonly read: () => number; readonly close: () => void };

export function pickRecorderType(isTypeSupported: (type: string) => boolean): string {
  return RECORDER_TYPES.find((type) => isTypeSupported(type)) ?? "";
}

export function voiceNoteFileName(type: string): string {
  if (type.includes("ogg")) return "voice-note.ogg";
  if (type.includes("mp4")) return "voice-note.m4a";
  return "voice-note.webm";
}

export function formatClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Folds any number of level samples into `count` bars, keeping each slice's loudest moment so short words stay visible. */
export function foldPeaks(samples: readonly number[], count = VOICE_NOTE_BARS): number[] {
  if (samples.length === 0) return Array.from({ length: count }, () => 0);
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor((index * samples.length) / count);
    const end = Math.max(start + 1, Math.floor(((index + 1) * samples.length) / count));
    let peak = 0;
    for (let at = start; at < end && at < samples.length; at++) peak = Math.max(peak, samples[at] ?? 0);
    return peak;
  });
}

export function microphoneFailureMessage(cause: unknown): string {
  const name = cause instanceof DOMException || cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone is blocked. Allow it in your browser’s site settings, or type instead.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found. You can type or attach a screenshot instead.";
  if (name === "NotReadableError") return "Your microphone is busy in another app. Close it and try again.";
  return "Recording could not start. You can type or attach a screenshot instead.";
}

export function browserVoiceRecorderPlatform(): VoiceRecorderPlatform | undefined {
  const media = globalThis.navigator?.mediaDevices;
  const Recorder = globalThis.MediaRecorder;
  if (!media?.getUserMedia || !Recorder || globalThis.isSecureContext === false) return undefined;
  return {
    getUserMedia: (constraints) => media.getUserMedia(constraints),
    MediaRecorder: Recorder,
    createLevelMeter: browserLevelMeter,
    now: () => performance.now(),
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
  };
}

function browserLevelMeter(stream: MediaStream): LevelMeter | undefined {
  const Context = globalThis.AudioContext;
  if (!Context) return undefined;
  const context = new Context();
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    read: () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      // Speech RMS sits around 0.02 to 0.2; a square-root curve keeps quiet talk visible without clipping loud talk.
      return Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length) * 6));
    },
    close: () => {
      source.disconnect();
      void context.close().catch(() => undefined);
    },
  };
}

export type VoiceRecorder = {
  readonly getState: () => VoiceRecorderState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly start: (deviceId?: string | null) => Promise<void>;
  /** Finishes the note and resolves once it is ready, so Send can stop and send in one press. */
  readonly stop: () => Promise<VoiceNote | undefined>;
  /** Drops the recording or the finished note and releases everything it holds. */
  readonly discard: () => void;
};

export function createVoiceRecorder(platform: VoiceRecorderPlatform, maxMs = VOICE_NOTE_MAX_MS): VoiceRecorder {
  let state: VoiceRecorderState = { status: "idle" };
  const listeners = new Set<() => void>();
  let generation = 0;
  let session: { stream: MediaStream; recorder: MediaRecorder; meter?: LevelMeter; stopTicks: () => void; samples: number[]; startedAt: number; finished: Promise<VoiceNote | undefined> } | undefined;

  const set = (next: VoiceRecorderState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const release = () => {
    const current = session;
    session = undefined;
    if (!current) return;
    current.stopTicks();
    current.meter?.close();
    for (const track of current.stream.getTracks()) track.stop();
  };
  const revoke = () => {
    if (state.status === "recorded") platform.revokeObjectURL(state.note.url);
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async start(deviceId) {
      if (state.status === "requesting" || state.status === "recording") return;
      revoke();
      const attempt = ++generation;
      set({ status: "requesting" });
      let stream: MediaStream;
      try {
        stream = await platform.getUserMedia({ audio: { ...(deviceId ? { deviceId: { ideal: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      } catch (cause) {
        if (attempt === generation) set({ status: "failed", message: microphoneFailureMessage(cause) });
        return;
      }
      if (attempt !== generation) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const type = pickRecorderType((candidate) => platform.MediaRecorder.isTypeSupported?.(candidate) ?? false);
      let recorder: MediaRecorder;
      try {
        recorder = new platform.MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
      } catch (cause) {
        for (const track of stream.getTracks()) track.stop();
        set({ status: "failed", message: microphoneFailureMessage(cause) });
        return;
      }
      const chunks: Blob[] = [];
      const samples: number[] = [];
      const startedAt = platform.now();
      let resolveFinished: (note: VoiceNote | undefined) => void = () => undefined;
      const finished = new Promise<VoiceNote | undefined>((resolve) => {
        resolveFinished = resolve;
      });
      const meter = platform.createLevelMeter(stream);
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      });
      recorder.addEventListener("stop", () => {
        const durationMs = Math.min(maxMs, platform.now() - startedAt);
        if (session?.recorder === recorder) release();
        if (attempt !== generation || chunks.length === 0) {
          if (attempt === generation) set({ status: "idle" });
          resolveFinished(undefined);
          return;
        }
        const recordedType = recorder.mimeType || type || chunks[0]?.type || "audio/webm";
        const file = new File(chunks, voiceNoteFileName(recordedType), { type: recordedType });
        const note = { file, url: platform.createObjectURL(file), durationMs, peaks: foldPeaks(samples) };
        set({ status: "recorded", note });
        resolveFinished(note);
      });
      const stopTicks = platform.every(80, () => {
        if (state.status !== "recording") return;
        const elapsedMs = platform.now() - startedAt;
        const level = meter?.read() ?? 0;
        samples.push(level);
        set({ status: "recording", elapsedMs, levels: [...state.levels.slice(1 - VOICE_NOTE_BARS), level] });
        if (elapsedMs >= maxMs && recorder.state === "recording") recorder.stop();
      });
      // A track that ends on its own (the device was unplugged or the browser revoked it) keeps what was recorded.
      for (const track of stream.getAudioTracks()) track.addEventListener("ended", () => recorder.state === "recording" && recorder.stop());
      session = { stream, recorder, meter, stopTicks, samples, startedAt, finished };
      recorder.start(1000);
      set({ status: "recording", elapsedMs: 0, levels: Array.from({ length: VOICE_NOTE_BARS }, () => 0) });
    },
    stop() {
      if (state.status === "requesting") {
        generation++;
        set({ status: "idle" });
        return Promise.resolve(undefined);
      }
      if (state.status === "recorded") return Promise.resolve(state.note);
      if (!session) return Promise.resolve(undefined);
      if (session.recorder.state === "recording") session.recorder.stop();
      return session.finished;
    },
    discard() {
      generation++;
      revoke();
      if (session?.recorder.state === "recording") session.recorder.stop();
      release();
      set({ status: "idle" });
    },
  };
}
