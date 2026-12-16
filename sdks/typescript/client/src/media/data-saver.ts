import type { MediaPublication } from "./plane";
import type { SFURemoteTrack } from "./types";

/**
 * What Data Saver holds back from this person's own downlink. `low_video` keeps only the camera of the remote
 * Participant heard most recently, at its lowest layer; `audio_only` keeps no remote camera. Microphones and screen
 * shares always stay, and nobody else in the call receives anything different.
 */
export type DataSaverMode = "off" | "low_video" | "audio_only";

/** One SFU client's Data Saver: the mode, and the speaker whose camera `low_video` keeps. */
export class DataSaver {
  #mode: DataSaverMode = "off";
  readonly #speaker = new RemoteSpeaker();
  readonly #changed: () => void;

  /** `changed` runs whenever the cameras it allows change, so the client re-pulls and shows the holds at once, before the SFU answers. */
  constructor(changed: () => void) {
    this.#changed = changed;
  }

  /** The highest camera layer to ask for. */
  get layer(): "h" | "l" {
    return this.#mode === "off" ? "h" : "l";
  }

  set(mode: DataSaverMode): void {
    if (mode === this.#mode) return;
    this.#mode = mode;
    if (mode !== "low_video") this.#speaker.reset();
    this.#changed();
  }

  /** Whether one remote publication may come through. Microphones and screen shares always may. */
  allows(publication: Pick<MediaPublication, "participantId" | "source">): boolean {
    if (this.#mode === "off" || publication.source !== "camera") return true;
    return this.#mode === "low_video" && publication.participantId === this.#speaker.participantId;
  }

  /** Reads one stats report and the connection's receivers while `low_video` follows the speaker. */
  observe(report: RTCStatsReport, receivers: readonly RTCRtpReceiver[], remoteTracks: Iterable<SFURemoteTrack>): void {
    if (this.#mode !== "low_video") return;
    const microphones = new Map([...remoteTracks].filter(({ source }) => source === "microphone").map(({ track, participantId }) => [track.id, participantId]));
    const sent = new Map(receivers.map((receiver) => [receiver.track.id, receiver.getSynchronizationSources()[0]?.audioLevel ?? 0]));
    if (this.#speaker.observe(report, microphones, sent)) this.#changed();
  }

  /** Marks each remote camera it holds back: it sends no frames, so a tile shows the person instead of a frozen picture. */
  mark(tracks: readonly SFURemoteTrack[]): readonly SFURemoteTrack[] {
    return tracks.map((track) => (this.allows(track) ? track : { ...track, heldForDataSaver: true }));
  }
}

// RMS of the received audio over one stats window, where 1 is full scale. Speech sits well above it (about -30 dBFS);
// the noise a browser's suppression leaves sits well below.
const SPEAKING_RMS = 0.015;
// Another voice takes over after it was the loudest for this many windows in a row (one a second), so a cough or a
// short "yes" does not move the video.
const TAKEOVER_WINDOWS = 2;
// A voice counts as louder than the speaker only past this ratio (about 3.5 dB), so two people at the same level do not
// trade the video back and forth.
const TAKEOVER_MARGIN = 1.5;

type EnergyMark = { readonly energy: number; readonly duration: number };

/**
 * Picks the remote Participant heard most recently from each pulled microphone's audio. Sync does not report who speaks,
 * so the receiver measures it. The speaker stays through silence and changes only when another voice is clearly louder
 * for two windows in a row, or at once when nobody held it.
 */
export class RemoteSpeaker {
  participantId: string | null = null;
  #challenger: string | null = null;
  #windows = 0;
  #marks = new Map<string, EnergyMark>();

  /**
   * Reads one window. `microphones` maps a received microphone track's id to its Participant, and `sent` maps a track's id
   * to the level its latest packet carried (RFC 6464). Returns whether the speaker changed.
   */
  observe(report: RTCStatsReport, microphones: ReadonlyMap<string, string>, sent: ReadonlyMap<string, number>): boolean {
    const previous = this.participantId;
    const loudest = this.#loudest(report, microphones, sent);
    if (previous !== null && ![...microphones.values()].includes(previous)) this.participantId = null;
    this.#windows = loudest !== null && loudest === this.#challenger ? this.#windows + 1 : 1;
    this.#challenger = loudest;
    if (loudest !== null && (this.participantId === null || (loudest !== this.participantId && this.#windows >= TAKEOVER_WINDOWS))) this.participantId = loudest;
    return this.participantId !== previous;
  }

  reset(): void {
    this.participantId = this.#challenger = null;
    this.#marks.clear();
  }

  // Each microphone's RMS over the window from the playout energy counters. A track the browser does not play out (a muted
  // or blocked element) gains no energy, and the first window has nothing to compare, so those read the louder of the
  // instant playout level and the level the sender put in its latest packet. Only this window's tracks keep a mark, so a departed microphone leaves none behind.
  #loudest(report: RTCStatsReport, microphones: ReadonlyMap<string, string>, sent: ReadonlyMap<string, number>): string | null {
    const rows = new Map([...report.values()].filter((row) => row.type === "inbound-rtp" && row.kind === "audio").map((row) => [row.trackIdentifier, row]));
    const marks = new Map<string, EnergyMark>();
    let loudest: string | null = null;
    let top = SPEAKING_RMS;
    let own = 0;
    for (const [trackId, participantId] of microphones) {
      const { totalAudioEnergy: energy, totalSamplesDuration: duration, audioLevel } = rows.get(trackId) ?? {};
      const mark = this.#marks.get(trackId);
      let level = Math.max(sent.get(trackId) ?? 0, typeof audioLevel === "number" ? audioLevel : 0);
      if (typeof energy === "number" && typeof duration === "number") {
        marks.set(trackId, { energy, duration });
        if (mark && duration > mark.duration && energy > mark.energy) level = Math.sqrt((energy - mark.energy) / (duration - mark.duration));
      }
      if (participantId === this.participantId) own = level;
      if (level >= top) [loudest, top] = [participantId, level];
    }
    this.#marks = marks;
    return own * TAKEOVER_MARGIN >= top ? this.participantId : loudest;
  }
}
