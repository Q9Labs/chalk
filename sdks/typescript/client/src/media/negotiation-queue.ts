// Offers, answers and the requests between them run one step at a time, because a peer connection takes one description
// exchange at a time. A step belongs to the connection it started on. A browser never settles a createOffer, createAnswer,
// setLocalDescription or setRemoteDescription whose connection closes meanwhile (Chrome 151 and Firefox 159, 8 of 8 each),
// so closing a connection ends its step here: the next connection never waits for the last one.
import { SFUError } from "./types";

/** The step's connection closed. Not a failure of the call: the connection that took its place carries on. */
export class ConnectionClosedError extends SFUError {
  constructor() {
    super("The media connection closed", "stale_generation");
  }
}

/** What an operation can ask of the queue while it holds its turn. */
export interface NegotiationStep {
  /** Runs `replace`, which closes the step's own connection. The step keeps its turn and goes on with the new connection. */
  readonly replacesConnection: <T>(replace: () => Promise<T>) => Promise<T>;
}

export interface NegotiationOptions {
  /** Throws when the operation is out of date by the time its turn comes. */
  readonly requireCurrent: () => void;
  readonly timeoutMs: number;
  readonly timeout: SFUError;
  /** The step failed or ran out of time while its connection was open. Never called for a connection that closed. */
  readonly failed: (error: unknown) => void;
  /** The step only closes publications on the server. It gives up its turn with its connection, but its request still finishes. */
  readonly finishesAlone?: boolean;
}

export class NegotiationQueue {
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #running: { replacing: boolean; readonly connectionClosed: () => void } | null = null;
  readonly #browserWork = new Set<() => void>();

  /** Steps that hold a turn or wait for one. */
  get pending(): number {
    return this.#pending;
  }

  run<T>(operation: (step: NegotiationStep) => Promise<T>, options: NegotiationOptions): Promise<T> {
    this.#pending += 1;
    const turn = this.#tail;
    let giveUpTurn = () => {};
    const over = new Promise<void>((resolve) => (giveUpTurn = resolve));
    this.#tail = turn.then(() => over);
    return new Promise<T>((resolve, reject) => {
      let holdsTurn = true;
      const endTurn = () => {
        if (!holdsTurn) return;
        holdsTurn = false;
        this.#pending -= 1;
        if (this.#running === running) this.#running = null;
        giveUpTurn();
      };
      const fail = (error: unknown) => {
        const connectionOpen = holdsTurn;
        globalThis.clearTimeout(timer);
        endTurn();
        reject(error);
        if (connectionOpen) options.failed(error);
      };
      const running = {
        replacing: false,
        connectionClosed: () => {
          endTurn();
          if (!options.finishesAlone) fail(new ConnectionClosedError());
        },
      };
      let expired = false;
      const timer = globalThis.setTimeout(() => {
        expired = true;
        fail(options.timeout);
      }, options.timeoutMs);
      const step: NegotiationStep = {
        replacesConnection: async (replace) => {
          // A late answer on a closed connection must not replace the connection that took its place.
          if (!holdsTurn) throw new ConnectionClosedError();
          running.replacing = true;
          try {
            return await replace();
          } finally {
            running.replacing = false;
          }
        },
      };
      void turn.then(async () => {
        if (expired) return;
        this.#running = running;
        try {
          options.requireCurrent();
          const value = await operation(step);
          globalThis.clearTimeout(timer);
          endTurn();
          resolve(value);
        } catch (error) {
          fail(error);
        }
      });
    });
  }

  /** Settles with the browser's answer, or as soon as the connection it works on closes. */
  whileOpen<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const closed = () => reject(new ConnectionClosedError());
      this.#browserWork.add(closed);
      void work.then(resolve, reject).finally(() => this.#browserWork.delete(closed));
    });
  }

  /** The connection is about to close. `replaced` when the step that holds the turn may have asked for that itself. */
  connectionClosed(replaced: boolean): void {
    const work = [...this.#browserWork];
    this.#browserWork.clear();
    for (const end of work) end();
    if (this.#running && !(replaced && this.#running.replacing)) this.#running.connectionClosed();
  }
}
