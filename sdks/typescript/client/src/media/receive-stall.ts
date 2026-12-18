import type { MediaPublication } from "./plane";
import type { SFURemoteTrack } from "./types";

export const RECEIVE_STALL_WINDOW_MS = 7000;
export const RECEIVE_STARTUP_GRACE_MS = 20_000;
/**
 * A still screen sends nothing, and the SFU calls its source inactive only after 10 s (`screenIdleAfter` in the SFU's layers.go).
 * A shorter window reads the SFU before it knows, and takes a still slide for a stall.
 */
const SCREEN_STALL_WINDOW_MS = 15_000;
/** Media that sent nothing for this long is not arriving now. A silent microphone still sends a packet every 400 ms. */
const QUIET_AFTER_MS = 3000;
const MAX_SAMPLE_GAP_MS = 3000;

export type ReceivePacketSample = {
  readonly publicationId: string;
  readonly trackId: string;
  readonly packets: number;
  /** How long this track may send nothing once it has flowed. */
  readonly stallAfterMs?: number;
};

type ReceiveProgress = { trackId: string; packets: number; advancedAt: number; flowing: boolean; flowingSince: number };

/** Only consecutive, timely observations of expected media establish a stall. */
export class ReceiveStallDetector {
  readonly #progress = new Map<string, ReceiveProgress>();
  #sampledAt: number | undefined;

  forget(publicationId: string): void {
    this.#progress.delete(publicationId);
  }

  clear(): void {
    this.#progress.clear();
    this.#sampledAt = undefined;
  }

  sample(now: number, tracks: readonly ReceivePacketSample[]): { readonly stalled: readonly string[]; readonly advanced: readonly string[]; readonly resumed: readonly string[] } {
    if (this.#sampledAt !== undefined && (now - this.#sampledAt > MAX_SAMPLE_GAP_MS || now < this.#sampledAt)) this.clear();
    this.#sampledAt = now;
    const observed = new Set(tracks.map((track) => track.publicationId));
    for (const id of this.#progress.keys()) if (!observed.has(id)) this.#progress.delete(id);
    const observations = tracks.map((track) => ({ id: track.publicationId, outcome: this.#observeTrack(now, track) }));
    return {
      stalled: observations.filter((track) => track.outcome === "stalled").map((track) => track.id),
      resumed: observations.filter((track) => track.outcome === "resumed").map((track) => track.id),
      advanced: observations.filter((track) => track.outcome === "advanced" || track.outcome === "resumed").map((track) => track.id),
    };
  }

  /** Whether this publication's packets arrive now, or undefined when they are not counted or it is too early to say. */
  arriving(now: number, publicationId: string): boolean | undefined {
    const progress = this.#progress.get(publicationId);
    if (!progress) return undefined;
    if (now - progress.advancedAt >= QUIET_AFTER_MS) return false;
    return progress.flowing || undefined;
  }

  #observeTrack(now: number, { publicationId, trackId, packets, stallAfterMs = RECEIVE_STALL_WINDOW_MS }: ReceivePacketSample): "stalled" | "advanced" | "resumed" | null {
    const previous = this.#progress.get(publicationId);
    const sameTrack = previous?.trackId === trackId;
    if (sameTrack && previous.packets === packets) {
      const window = previous.flowing ? stallAfterMs : RECEIVE_STARTUP_GRACE_MS;
      return now - previous.advancedAt >= window ? "stalled" : null;
    }
    return this.#advanceTrack(now, { publicationId, trackId, packets }, previous);
  }

  #advanceTrack(now: number, { publicationId, trackId, packets }: ReceivePacketSample, previous: ReceiveProgress | undefined): "advanced" | "resumed" | null {
    const advanced = previous?.trackId === trackId && packets > previous.packets;
    const flowingSince = advanced && now - previous.advancedAt < RECEIVE_STALL_WINDOW_MS ? previous.flowingSince : now;
    this.#progress.set(publicationId, { trackId, packets, advancedAt: now, flowing: advanced, flowingSince });
    if (!advanced) return null;
    return now - flowingSince >= RECEIVE_STALL_WINDOW_MS ? "resumed" : "advanced";
  }
}

export type ReceiveStallObservation = {
  readonly event: "receive_stalled";
  readonly scope: "partial" | "all";
  readonly observedAtMs: number;
  readonly expectedTracks: number;
  readonly stalledTracks: number;
};
const MAX_RECEIVE_REBUILDS = 2;
const MAX_RECEIVE_OBSERVATIONS = 32;
const NONE_QUIET: readonly string[] = Object.freeze([]);

/**
 * Owns eligibility, pending stalls and the budget across replacement peers.
 * Rebuild budgets belong to a remote participant's source, not to one publication id:
 * a rebuild republishes every local track, and the peers' replacement publications must not renew them.
 */
export class ReceiveStallRecovery {
  readonly #detector = new ReceiveStallDetector();
  readonly #attempts = new Map<string, number>();
  readonly #sources = new Map<string, string>();
  readonly #repulled = new Set<string>();
  // Re-pulled but not yet restored. Retired receivers vanish from stats, so this cannot depend on detector samples.
  readonly #awaiting = new Set<string>();
  readonly #identities = new Map<string, SFURemoteTrack>();
  // Publications the SFU found gone at their publisher (track_not_found). Sync can advertise them a while longer, but publication ids are
  // versioned per connection and never come back, so they expect no packets until their identity is withdrawn and forgotten.
  readonly #gone = new Set<string>();
  #expected = new Set<string>();
  #screens = new Set<string>();
  #stalled = new Set<string>();
  #active: readonly string[] = [];
  // Whether media other than a screen share arrives. While it does the connection works, whatever a share does.
  #otherMediaArrives = false;
  #quiet: readonly string[] = NONE_QUIET;
  #observations: readonly ReceiveStallObservation[] = Object.freeze([]);

  get observations(): readonly ReceiveStallObservation[] {
    return this.#observations;
  }

  /** Publications on which no packet arrives now. Frozen; the same array until it changes. */
  get quiet(): readonly string[] {
    return this.#quiet;
  }

  expect(publications: readonly MediaPublication[], participantId: string): void {
    const enabled = publications.filter((publication) => publication.participantId !== participantId && publication.enabled);
    this.#expected = new Set(enabled.flatMap((publication) => (publication.publicationId ? [publication.publicationId] : [])));
    this.#screens = new Set(enabled.filter((publication) => publication.source === "screen").map((publication) => publication.participantId));
    this.#pruneWithdrawn(publications);
    this.#pruneAttempts(publications);
    for (const publication of this.#identities.values()) {
      if (this.#isExpected(publication)) continue;
      this.#detector.forget(publication.publicationId);
      this.#stalled.delete(publication.publicationId);
      this.#awaiting.delete(publication.publicationId);
    }
    this.#active = [...this.#identities.values()].filter((publication) => this.#isExpected(publication)).map((publication) => publication.publicationId);
  }

  suspend(): void {
    this.#expected.clear();
    this.#screens.clear();
    this.clear();
  }

  #pruneWithdrawn(publications: readonly MediaPublication[]): void {
    const advertised = new Set(publications.map((publication) => publication.publicationId));
    const screens = new Set(publications.filter((publication) => publication.source === "screen").map((publication) => publication.participantId));
    for (const [key, publication] of this.#identities) {
      if (advertised.has(publication.publicationId) || (publication.source === "screen_audio" && screens.has(publication.participantId))) continue;
      this.#forget(publication.publicationId);
      this.#identities.delete(key);
    }
  }

  #pruneAttempts(publications: readonly MediaPublication[]): void {
    const advertised = new Set(publications.flatMap((publication) => (publication.source === "screen" ? [sourceKey(publication), sourceKey({ ...publication, source: "screen_audio" })] : [sourceKey(publication)])));
    for (const key of this.#attempts.keys()) if (!advertised.has(key)) this.#attempts.delete(key);
  }

  isStalled(publicationId: string): boolean {
    return this.#stalled.has(publicationId);
  }

  canRepull(id: string): boolean {
    return this.#stalled.has(id) && !this.#repulled.has(id);
  }

  reserveRepull(id: string): boolean {
    if (!this.canRepull(id)) return false;
    this.#repulled.add(id);
    this.#awaiting.add(id);
    return true;
  }

  /** A stalled publication's re-pull found no such track at the publisher, so this silence is the publisher's, not a receive stall. */
  gone(id: string): void {
    // Only a re-pull counts: a first pull can miss a republished track the provider has not taken yet.
    if (!this.#awaiting.has(id)) return;
    this.#gone.add(id);
    this.restarted(id);
  }

  /** Whether a re-pull that did not restore this publication leaves media missing: not once it is gone at its publisher or withdrawn. */
  owes(id: string): boolean {
    const publication = this.#identities.get(this.#sources.get(id) ?? "");
    return publication?.publicationId === id && this.#isExpected(publication);
  }

  restarted(id: string): void {
    this.#detector.forget(id);
    this.#stalled.delete(id);
    this.#awaiting.delete(id);
  }

  canRebuild(id?: string): boolean {
    return this.#active.some((active) => (id === undefined || id === active) && this.#stalled.has(active) && this.#rebuildsLeft(active) && !this.#onlyShareIsSilent(active));
  }

  /** A new connection cannot help a silent share while other media still arrives on this one, and it would interrupt that media. */
  #onlyShareIsSilent(id: string): boolean {
    return this.#otherMediaArrives && this.#sourceOf(id) === "screen";
  }

  #sourceOf(id: string): string | undefined {
    return this.#identities.get(this.#sources.get(id) ?? "")?.source;
  }

  reserveRebuild(): boolean {
    if (!this.canRebuild()) return false;
    for (const id of this.#active) {
      const source = this.#sources.get(id);
      if (source !== undefined && this.canRebuild(id)) this.#attempts.set(source, (this.#attempts.get(source) ?? 0) + 1);
    }
    return true;
  }

  #rebuildsLeft(id: string): boolean {
    const source = this.#sources.get(id);
    return source !== undefined && (this.#attempts.get(source) ?? 0) < MAX_RECEIVE_REBUILDS;
  }

  /** The media connection was replaced: its receivers are gone, so nothing is awaiting a restore. */
  replaced(): void {
    this.#awaiting.clear();
    this.clear();
  }

  clear(): void {
    this.#detector.clear();
    this.#stalled.clear();
    this.#active = [];
    this.#otherMediaArrives = false;
    this.#quiet = NONE_QUIET;
  }

  /**
   * `held` names publications whose silence is not a stall yet, such as a video the SFU paused for network.
   * `paused` holds the ids this viewer paused, which are left out of `tracks` because they send nothing on purpose.
   */
  sample(now: number, connection: RTCPeerConnection, report: RTCStatsReport, tracks: Iterable<SFURemoteTrack>, held: (publicationId: string) => boolean = () => false, paused: ReadonlySet<string> = new Set()): { readonly stalled: readonly string[]; readonly advanced: readonly string[]; readonly newlyStalled: readonly string[] } {
    const active = [...tracks].filter((publication) => this.#isExpected(publication));
    for (const publication of active) this.#rememberIdentity(publication);
    this.#active = active.map((publication) => publication.publicationId);
    const samples = active.flatMap((publication) => receivePacketSample(connection, report, publication) ?? []);
    const detected = this.#detector.sample(now, samples);
    const { advanced, resumed } = detected;
    // The detector keeps counting a held publication's silence, so a stall confirmed later is declared at once.
    const stalled = detected.stalled.filter((id) => !held(id));
    for (const id of resumed) {
      const source = this.#sources.get(id);
      if (source !== undefined) this.#attempts.delete(source);
      this.#repulled.delete(id);
      this.#awaiting.delete(id);
    }
    this.#observeArrivals(now, paused);
    const newlyStalled = stalled.filter((id) => !this.#stalled.has(id));
    const unrestored = this.#active.filter((id) => this.#awaiting.has(id) && !stalled.includes(id));
    this.#stalled = new Set([...stalled, ...unrestored]);
    if (newlyStalled.length) this.#record(now);
    return { stalled: [...stalled, ...unrestored], advanced, newlyStalled };
  }

  #observeArrivals(now: number, paused: ReadonlySet<string>): void {
    this.#otherMediaArrives = this.#active.some((id) => this.#sourceOf(id) !== "screen" && this.#detector.arriving(now, id));
    // A re-pulled publication stays quiet until a packet proves the re-pull worked.
    const quiet = [...this.#active.filter((id) => !(this.#detector.arriving(now, id) ?? !this.#repulled.has(id))), ...paused];
    if (quiet.length !== this.#quiet.length || quiet.some((id, index) => id !== this.#quiet[index])) this.#quiet = quiet.length ? Object.freeze(quiet) : NONE_QUIET;
  }

  #isExpected(publication: SFURemoteTrack): boolean {
    if (this.#gone.has(publication.publicationId)) return false;
    return publication.source === "screen_audio" ? this.#screens.has(publication.participantId) : this.#expected.has(publication.publicationId);
  }

  #rememberIdentity(publication: SFURemoteTrack): void {
    const key = sourceKey(publication);
    const previous = this.#identities.get(key);
    if (previous && previous.publicationId !== publication.publicationId) this.#forget(previous.publicationId);
    this.#identities.set(key, publication);
    this.#sources.set(publication.publicationId, key);
  }

  #forget(id: string): void {
    this.#gone.delete(id);
    this.#detector.forget(id);
    this.#stalled.delete(id);
    this.#awaiting.delete(id);
    this.#repulled.delete(id);
    this.#sources.delete(id);
  }

  #record(now: number): void {
    const observation = Object.freeze({ event: "receive_stalled" as const, scope: this.#active.every((id) => this.#stalled.has(id)) ? ("all" as const) : ("partial" as const), observedAtMs: now, expectedTracks: this.#active.length, stalledTracks: this.#stalled.size });
    this.#observations = Object.freeze([...this.#observations.slice(-(MAX_RECEIVE_OBSERVATIONS - 1)), observation]);
  }
}

function sourceKey({ participantId, source }: { readonly participantId: string; readonly source: string }): string {
  return `${participantId}\0${source}`;
}

function receivePacketSample(connection: RTCPeerConnection, report: RTCStatsReport, publication: SFURemoteTrack): ReceivePacketSample | undefined {
  const rows = [...report.values()].filter((row) => row.type === "inbound-rtp" && row.trackIdentifier === publication.track.id);
  if (rows.some((row) => !Number.isSafeInteger(row.packetsReceived) || row.packetsReceived < 0)) return;
  if (publication.track.kind === "audio" && !audioPacketCadenceKnown(connection, report, publication.track, rows)) return;
  return { publicationId: publication.publicationId, trackId: publication.track.id, packets: rows.reduce((sum, row) => sum + row.packetsReceived, 0), ...(publication.source === "screen" ? { stallAfterMs: SCREEN_STALL_WINDOW_MS } : {}) };
}

function audioPacketCadenceKnown(connection: RTCPeerConnection, report: RTCStatsReport, track: MediaStreamTrack, rows: readonly RTCInboundRtpStreamStats[]): boolean {
  // Before the first RTP row, negotiated receiver codecs still identify Opus.
  const negotiated = rows.length
    ? rows.map((row) => (row.codecId ? report.get(row.codecId) : undefined))
    : (connection
        .getReceivers()
        .find((receiver) => receiver.track.id === track.id)
        ?.getParameters().codecs ?? []);
  const opus = negotiated.filter((codec) => codec?.mimeType?.toLowerCase() === "audio/opus");
  // Opus DTX still sends periodic silence packets; unknown cadence is excluded.
  return opus.length > 0 && opus.every((codec) => typeof codec.sdpFmtpLine === "string");
}
