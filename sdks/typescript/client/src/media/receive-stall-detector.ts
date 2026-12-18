const RECEIVE_STALL_WINDOW_MS = 7000;
const RECEIVE_STARTUP_GRACE_MS = 20_000;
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
