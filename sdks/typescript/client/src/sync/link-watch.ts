/**
 * Decides whether a Sync drop is proven short. Contact is proven only by a ping and the pong that answers it: the pong proves
 * contact at the moment the ping was SENT, and only when the round trip took 0 to `ROUND_TRIP_MS` on both the wall clock and the
 * monotonic clock, with no page freeze, resume or discard in between. A pong that was buffered through a suspend shows a long round
 * trip, a clock step back shows a negative one, and neither proves anything. No other frame proves contact, because a frame says
 * when the page processed it, not when Sync sent it.
 *
 * A pong answers the oldest ping in flight, and no ping is ever evicted. A ping or pong that is lost therefore only makes later
 * pongs pair with an older ping, which records an earlier contact and a longer round trip: it fails closed, and proof stops once the
 * pairing skew passes `ROUND_TRIP_MS`. The one assumption is that Sync sends exactly one pong per ping; a duplicate pong is the only
 * way to pair with a newer ping, and a ping sequence number would remove it. A late pong proves nothing and changes nothing else.
 *
 * A socket can also go silent while the network is fine: one connection's replies stop arriving and every new connection works. So
 * `pinged()` returns false, and the client replaces the socket, once no pong at all has come for `SILENT_SOCKET_MS` of time the page
 * was awake. A tick adds at most `AWAKE_STEP_MS`, so a page that slept first gets time to read the pongs that waited for it. The limit
 * is drawn per socket: if Sync itself stops answering, its clients do not all reconnect at the same moment. A page whose timers run
 * once a minute collects awake time too slowly, so a socket whose oldest ping is over `UNANSWERED_LIMIT_MS` old is replaced as well.
 * `restart()` starts both counts again on the next socket.
 *
 * A drop is long when any of these holds, and nothing else makes it long (a hidden tab, throttled timers and a slow network do not):
 * - no contact was ever proven;
 * - either clock went backwards since the last proven contact;
 * - either clock advanced `LONG_DROP_MS` or more since the last proven contact;
 * - the page was frozen, resumed or discarded since then.
 *
 * Known gap: a tab hidden for over 5 minutes with no live WebRTC connection runs its timers once a minute, so it sends one ping a
 * minute and its last proof can be nearly 60 s old when the link drops. A short drop then reads long and the source turns off.
 * That errs toward off, and Chrome exempts a page that holds a live WebRTC connection.
 *
 */
const LONG_DROP_MS = 60_000;
const ROUND_TRIP_MS = 5_000;
const UNANSWERED_LIMIT_MS = 60_000;
const SILENT_SOCKET_MS = { from: 10_000, to: 15_000 } as const;
const AWAKE_STEP_MS = 2_000;

/** How long the page has waited, awake, since the last pong, and how many pings went out in that time. */
export type LinkSilence = { readonly ms: number; readonly pings: number };
const NO_SILENCE: LinkSilence = Object.freeze({ ms: 0, pings: 0 });

export type LinkReading = { readonly wall: number; readonly mono: number; readonly suspends: number };

export type LinkJudge = {
  /** The last proof of contact, or null before the first answered ping. */
  readonly proof: () => LinkReading | null;
  /** True unless the time since `proof` is proven short; a missing proof is long. */
  readonly longSince: (proof: LinkReading | null) => boolean;
};

export type LinkClock = { readonly wall: () => number; readonly mono: () => number };

/** The browser document, or any target that fires the Page Lifecycle `freeze` and `resume` events. */
export type PageLifecycle = {
  readonly addEventListener: (type: "freeze" | "resume", listener: () => void) => void;
  readonly removeEventListener: (type: "freeze" | "resume", listener: () => void) => void;
  readonly wasDiscarded?: boolean;
};

export class LinkWatch implements LinkJudge {
  readonly #clock: LinkClock;
  readonly #page: PageLifecycle | null;
  #suspends = 0;
  #pings: LinkReading[] = [];
  #proof: LinkReading | null = null;
  #silence = NO_SILENCE;
  #silenceLimit: number = SILENT_SOCKET_MS.to;
  #tickedAt = 0;
  readonly #suspended = (): void => {
    this.#suspends += 1;
  };

  constructor(clock: LinkClock, page: PageLifecycle | null) {
    this.#clock = clock;
    this.#page = page;
  }

  /** Listens for page suspension. Idempotent, and paired with `close`. */
  open(): void {
    this.close();
    this.#page?.addEventListener("freeze", this.#suspended);
    this.#page?.addEventListener("resume", this.#suspended);
  }

  close(): void {
    this.#page?.removeEventListener("freeze", this.#suspended);
    this.#page?.removeEventListener("resume", this.#suspended);
  }

  /** Call when a connection goes live: the previous socket's pings will not be answered. */
  restart(): void {
    this.#pings = [];
    this.#silence = NO_SILENCE;
    this.#silenceLimit = SILENT_SOCKET_MS.from + Math.random() * (SILENT_SOCKET_MS.to - SILENT_SOCKET_MS.from);
  }

  /** Call as a ping goes out, in the same order as the pings. False means the socket is dead and this ping must not be sent on it. */
  pinged(): boolean {
    const now = this.#read();
    const oldest = this.#pings[0];
    const { ms, pings } = this.#silence;
    const waited = pings === 0 ? 0 : Math.min(AWAKE_STEP_MS, Math.max(0, now.mono - this.#tickedAt));
    this.#tickedAt = now.mono;
    this.#silence = { ms: ms + waited, pings };
    if (this.#silence.ms >= this.#silenceLimit) return false;
    if (oldest !== undefined && (now.wall - oldest.wall > UNANSWERED_LIMIT_MS || now.mono - oldest.mono > UNANSWERED_LIMIT_MS)) return false;
    this.#pings.push(now);
    this.#silence = { ms: this.#silence.ms, pings: pings + 1 };
    return true;
  }

  silence(): LinkSilence {
    return this.#silence;
  }

  /** Call as a pong is received. It answers the oldest ping in flight, and proves contact only if the round trip was short. */
  ponged(): void {
    this.#silence = NO_SILENCE;
    const sent = this.#pings.shift();
    if (sent === undefined) return;
    const now = this.#read();
    const wall = now.wall - sent.wall;
    const mono = now.mono - sent.mono;
    if (wall < 0 || wall > ROUND_TRIP_MS || mono < 0 || mono > ROUND_TRIP_MS || now.suspends !== sent.suspends) return;
    this.#proof = sent;
  }

  proof(): LinkReading | null {
    return this.#proof;
  }

  longSince(proof: LinkReading | null): boolean {
    if (proof === null) return true;
    const now = this.#read();
    const wall = now.wall - proof.wall;
    const mono = now.mono - proof.mono;
    return wall < 0 || mono < 0 || wall >= LONG_DROP_MS || mono >= LONG_DROP_MS || now.suspends !== proof.suspends;
  }

  #read(): LinkReading {
    return { wall: this.#clock.wall(), mono: this.#clock.mono(), suspends: this.#suspends + (this.#page?.wasDiscarded === true ? 1 : 0) };
  }
}
