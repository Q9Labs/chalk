// The offers this side makes. Offers are made one at a time, so a local offer must not outlive its step in the negotiation
// queue. If one does, the diagnostic names where it came from. The browser may never answer on a connection that closes
// meanwhile, so every call here ends with the connection.
import { measureOffer, type OfferSize } from "./offer-size";
import { createLocalOffer } from "./peer-connection";
import type { SFULocalOfferDiagnostic, SFUSessionDescription } from "./types";

type LocalOfferOrigin = Exclude<SFULocalOfferDiagnostic["origin"], "outside_sdk">;

interface LocalOffersOps {
  readonly whileOpen: <T>(work: Promise<T>) => Promise<T>;
  readonly onDiagnostic: () => ((event: SFULocalOfferDiagnostic) => void) | undefined;
  readonly reportError: (error: unknown) => void;
}

export class LocalOffers {
  readonly #ops: LocalOffersOps;
  // The SDK call that started the pending local offer. Null once an answer or a rollback ends it.
  #last: { readonly connection: RTCPeerConnection; readonly origin: LocalOfferOrigin; readonly at: number } | null = null;

  constructor(ops: LocalOffersOps) {
    this.#ops = ops;
  }

  async create(connection: RTCPeerConnection, origin: LocalOfferOrigin, options?: RTCOfferOptions): Promise<SFUSessionDescription> {
    const description = await this.#ops.whileOpen(createLocalOffer(connection, options));
    this.#last = { connection, origin, at: Date.now() };
    return description;
  }

  /** The size of the next offer, without making one. */
  async measure(connection: RTCPeerConnection): Promise<OfferSize> {
    return measureOffer((await this.#ops.whileOpen(connection.createOffer())).sdp ?? "");
  }

  async accept(connection: RTCPeerConnection, answer: RTCSessionDescriptionInit): Promise<void> {
    await this.#ops.whileOpen(connection.setRemoteDescription(answer));
    this.#last = null;
  }

  async rollback(connection: RTCPeerConnection): Promise<void> {
    if (connection.signalingState !== "have-local-offer") return;
    try {
      await this.#ops.whileOpen(connection.setLocalDescription({ type: "rollback" }));
      this.#last = null;
    } catch (error) {
      this.#ops.reportError(error);
    }
  }

  reportPending(connection: RTCPeerConnection, where: SFULocalOfferDiagnostic["where"]): void {
    if (connection.signalingState !== "have-local-offer") return;
    const known = this.#last?.connection === connection ? this.#last : null;
    try {
      this.#ops.onDiagnostic()?.({ event: "local_offer_pending", where, origin: known?.origin ?? "outside_sdk", pendingMs: known ? Date.now() - known.at : null });
    } catch (error) {
      // A diagnostic callback must not abort the negotiation it describes.
      this.#ops.reportError(error);
    }
  }
}
