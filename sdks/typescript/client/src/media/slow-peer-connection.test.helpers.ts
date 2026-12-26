import { FakePeerConnection } from "./fake-peer-connection.test.helpers";

export const OPERATION_MS = 5;
export const NEVER = Number.POSITIVE_INFINITY;

/** A description operation takes time. One whose connection closes meanwhile never settles in Chrome 151 and Firefox 159; `lateMs` lets it settle after all. */
export class SlowPeerConnection extends FakePeerConnection {
  readonly cutOff: string[] = [];
  readonly lateMs: number;
  constructor(autoConnect: boolean, lateMs: number) {
    super(autoConnect);
    this.lateMs = lateMs;
  }
  async #browserTime<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (this.closed) throw new DOMException("The connection is closed", "InvalidStateError");
    await new Promise((resolve) => setTimeout(resolve, OPERATION_MS));
    if (this.closed) {
      this.cutOff.push(name);
      if (this.lateMs === NEVER) return new Promise<T>(() => {});
      await new Promise((resolve) => setTimeout(resolve, this.lateMs));
    }
    return run();
  }
  override close() {
    super.close();
    this.signalingState = "closed";
  }
  override createOffer(options?: RTCOfferOptions) {
    return this.#browserTime("createOffer", () => super.createOffer(options));
  }
  override createAnswer() {
    return this.#browserTime("createAnswer", () => super.createAnswer());
  }
  override setLocalDescription(description?: RTCSessionDescriptionInit) {
    return this.#browserTime(`setLocalDescription ${description?.type}`, () => super.setLocalDescription(description));
  }
  override setRemoteDescription(description?: RTCSessionDescriptionInit) {
    return this.#browserTime(`setRemoteDescription ${description?.type}`, () => super.setRemoteDescription(description));
  }
}
