import { describe, expect, it } from "vitest";
import { createVoiceRecorder, foldPeaks, formatClock, microphoneFailureMessage, pickRecorderType, voiceNoteFileName, type VoiceRecorderPlatform } from "./voice-recorder";

class FakeTrack extends EventTarget {
  readonly kind = "audio";
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

function fakePlatform(options: { readonly deny?: string; readonly typeSupported?: (type: string) => boolean } = {}) {
  let now = 0;
  const ticks = new Set<() => void>();
  const tracks: FakeTrack[] = [];
  const constraints: MediaStreamConstraints[] = [];
  const revoked: string[] = [];
  let release: ((stream: MediaStream) => void) | undefined;
  let hold = false;
  let meterClosed = 0;
  class FakeRecorder extends EventTarget {
    static isTypeSupported = options.typeSupported ?? ((type: string) => type === "audio/webm;codecs=opus");
    state: "inactive" | "recording" = "inactive";
    readonly mimeType: string;
    constructor(_stream: MediaStream, init?: MediaRecorderOptions) {
      super();
      this.mimeType = init?.mimeType ?? "";
    }
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state !== "recording") return;
      this.state = "inactive";
      const data = new Blob(["opus"], { type: this.mimeType });
      queueMicrotask(() => {
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data }));
        this.dispatchEvent(new Event("stop"));
      });
    }
  }
  const streamFor = () => {
    const track = new FakeTrack();
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
  };
  const platform: VoiceRecorderPlatform = {
    getUserMedia: (wanted) => {
      constraints.push(wanted);
      if (options.deny) return Promise.reject(new DOMException("denied", options.deny));
      if (hold) return new Promise((resolve) => (release = resolve));
      return Promise.resolve(streamFor());
    },
    MediaRecorder: FakeRecorder as unknown as typeof MediaRecorder,
    createLevelMeter: () => ({ read: () => 0.5, close: () => meterClosed++ }),
    now: () => now,
    createObjectURL: () => `blob:note-${tracks.length}`,
    revokeObjectURL: (url) => revoked.push(url),
    every: (_ms, tick) => {
      ticks.add(tick);
      return () => ticks.delete(tick);
    },
  };
  return {
    platform,
    tracks,
    constraints,
    revoked,
    meterClosed: () => meterClosed,
    advance(ms: number) {
      now += ms;
      for (const tick of [...ticks]) tick();
    },
    holdPermission() {
      hold = true;
    },
    grant() {
      release?.(streamFor());
    },
    ticking: () => ticks.size,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("voice recorder", () => {
  it("records into its own audio-only capture from the call's microphone and releases it when the note is done", async () => {
    const fake = fakePlatform();
    const recorder = createVoiceRecorder(fake.platform);
    await recorder.start("call-mic");
    expect(fake.constraints).toEqual([{ audio: { deviceId: { ideal: "call-mic" }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }]);
    fake.advance(4200);
    expect(recorder.getState()).toMatchObject({ status: "recording", elapsedMs: 4200 });
    const note = await recorder.stop();
    expect(note?.file.name).toBe("voice-note.webm");
    expect(note?.file.type).toBe("audio/webm;codecs=opus");
    expect(note?.durationMs).toBe(4200);
    expect(recorder.getState().status).toBe("recorded");
    expect(fake.tracks.every((track) => track.stopped)).toBe(true);
    expect(fake.meterClosed()).toBe(1);
    expect(fake.ticking()).toBe(0);
  });

  it("drops a recording and releases the microphone when discarded mid-take", async () => {
    const fake = fakePlatform();
    const recorder = createVoiceRecorder(fake.platform);
    await recorder.start();
    fake.advance(1000);
    recorder.discard();
    await flush();
    expect(recorder.getState().status).toBe("idle");
    expect(fake.tracks[0]?.stopped).toBe(true);
    expect(fake.ticking()).toBe(0);
  });

  it("stops a capture whose permission prompt resolves after the person already cancelled", async () => {
    const fake = fakePlatform();
    fake.holdPermission();
    const recorder = createVoiceRecorder(fake.platform);
    const started = recorder.start();
    expect(recorder.getState().status).toBe("requesting");
    recorder.discard();
    fake.grant();
    await started;
    expect(recorder.getState().status).toBe("idle");
    expect(fake.tracks[0]?.stopped).toBe(true);
  });

  it("explains a blocked microphone without opening anything", async () => {
    const fake = fakePlatform({ deny: "NotAllowedError" });
    const recorder = createVoiceRecorder(fake.platform);
    await recorder.start();
    expect(recorder.getState()).toEqual({ status: "failed", message: microphoneFailureMessage(new DOMException("", "NotAllowedError")) });
    expect(fake.tracks).toHaveLength(0);
  });

  it("stops on its own at the limit and keeps what was said", async () => {
    const fake = fakePlatform();
    const recorder = createVoiceRecorder(fake.platform, 3000);
    await recorder.start();
    fake.advance(1600);
    fake.advance(1600);
    await flush();
    expect(recorder.getState()).toMatchObject({ status: "recorded", note: { durationMs: 3000 } });
    expect(fake.tracks[0]?.stopped).toBe(true);
  });

  it("keeps the take when the microphone disappears mid-recording", async () => {
    const fake = fakePlatform();
    const recorder = createVoiceRecorder(fake.platform);
    await recorder.start();
    fake.advance(800);
    fake.tracks[0]?.dispatchEvent(new Event("ended"));
    await flush();
    expect(recorder.getState().status).toBe("recorded");
  });

  it("revokes the previous note's URL when re-recording or removing", async () => {
    const fake = fakePlatform();
    const recorder = createVoiceRecorder(fake.platform);
    await recorder.start();
    const first = await recorder.stop();
    await recorder.start();
    expect(fake.revoked).toEqual([first?.url]);
    await recorder.stop();
    recorder.discard();
    expect(fake.revoked).toHaveLength(2);
  });

  it("uses Safari's MP4 recording when WebM is unavailable", async () => {
    const fake = fakePlatform({ typeSupported: (type) => type === "audio/mp4" });
    const recorder = createVoiceRecorder(fake.platform);
    await recorder.start();
    const note = await recorder.stop();
    expect(note?.file.name).toBe("voice-note.m4a");
  });
});

describe("voice note helpers", () => {
  it("prefers Opus and falls back to the browser default", () => {
    expect(pickRecorderType(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickRecorderType((type) => type.startsWith("audio/ogg"))).toBe("audio/ogg;codecs=opus");
    expect(pickRecorderType(() => false)).toBe("");
    expect(voiceNoteFileName("audio/ogg;codecs=opus")).toBe("voice-note.ogg");
  });

  it("formats a clock and folds levels into bars that keep short peaks", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(75_900)).toBe("1:15");
    expect(foldPeaks([0.1, 0.9, 0.2, 0.3], 2)).toEqual([0.9, 0.3]);
    expect(foldPeaks([0.4], 3)).toEqual([0.4, 0.4, 0.4]);
    expect(foldPeaks([], 2)).toEqual([0, 0]);
  });
});
