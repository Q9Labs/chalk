export type AudioPlaybackSlice = {
  /** The browser refuses to play somebody's audio. A silenced chime alone never counts. */
  readonly blocked: boolean;
};

export type AudioElementObservation = {
  readonly played: (result: unknown) => void;
  readonly detach: () => void;
};

export type AudioContextObservation = {
  readonly detach: () => void;
};

type PlaybackElement = HTMLAudioElement;
type PlaybackContext = AudioContext;

type ElementEntry = {
  blocked: boolean;
  readonly health: AudioElementObservation;
  readonly onPlaying: () => void;
};

type ContextEntry = {
  blocked: boolean;
  readonly context: PlaybackContext;
  readonly onStateChange: () => void;
};

type AudioPlaybackOptions = {
  readonly observeElement: (track: MediaStreamTrack, element: PlaybackElement) => AudioElementObservation;
  readonly changed: () => void;
};

const UNBLOCKED: AudioPlaybackSlice = Object.freeze({ blocked: false });
/** Events that count as the person's activation for autoplay. A touch activates on its pointerup, not its pointerdown. */
const GESTURES = ["pointerdown", "pointerup", "click", "keydown"] as const;
/** How long a tap's click may take to follow its pointer event. A press that ends without a click waits this long. */
const CLICK_WAIT_MS = 500;

/**
 * Browser output evidence for the call's audio elements and AudioContexts.
 * While the browser blocks playback, the person's next tap, click or key anywhere on the page resumes it, as the toast button does.
 *
 * Sound can come back between a tap's pointer events and its click. A host that takes its "sound is off" button away at that moment
 * lets the click land on whatever lies underneath, so `blocked` stays true until the click is over.
 */
export class AudioPlayback {
  readonly #options: AudioPlaybackOptions;
  readonly #elements = new Map<PlaybackElement, ElementEntry>();
  readonly #contexts = new Set<ContextEntry>();
  #snapshot: AudioPlaybackSlice = UNBLOCKED;
  #tap: ReturnType<typeof setTimeout> | undefined;
  readonly #onGesture = (event: Event) => {
    if (event.type !== "keydown") this.#holdForTap(event.type === "click" ? 0 : CLICK_WAIT_MS);
    void this.resume();
  };

  constructor(options: AudioPlaybackOptions) {
    this.#options = options;
  }

  get snapshot(): AudioPlaybackSlice {
    return this.#snapshot;
  }

  observeElement(track: MediaStreamTrack, element: PlaybackElement): AudioElementObservation {
    const previous = this.#elements.get(element);
    previous?.health.detach();
    if (previous) element.removeEventListener("playing", previous.onPlaying);
    const health = this.#options.observeElement(track, element);
    const entry: ElementEntry = {
      blocked: previous?.blocked ?? false,
      health,
      onPlaying: () => {
        if (this.#elements.get(element) !== entry) return;
        entry.blocked = false;
        this.#publish();
      },
    };
    element.addEventListener("playing", entry.onPlaying);
    this.#elements.set(element, entry);
    return {
      played: (result) => this.#reportElementResult(element, entry, result),
      detach: () => {
        if (this.#elements.get(element) !== entry) return;
        this.#elements.delete(element);
        element.removeEventListener("playing", entry.onPlaying);
        health.detach();
        this.#publish();
      },
    };
  }

  observeAudioContext(context: PlaybackContext): AudioContextObservation {
    const entry: ContextEntry = {
      blocked: false,
      context,
      onStateChange: () => {
        entry.blocked = context.state === "suspended";
        this.#publish();
      },
    };
    context.addEventListener("statechange", entry.onStateChange);
    this.#contexts.add(entry);
    entry.onStateChange();
    return {
      detach: () => {
        if (!this.#contexts.delete(entry)) return;
        context.removeEventListener("statechange", entry.onStateChange);
        this.#publish();
      },
    };
  }

  async resume(): Promise<void> {
    const elements = [...this.#elements].filter(([, entry]) => entry.blocked);
    const contexts = [...new Set([...this.#contexts].filter((entry) => entry.blocked).map((entry) => entry.context))];
    await Promise.allSettled([
      ...elements.map(async ([element, entry]) => {
        try {
          await element.play();
          this.#reportElementResult(element, entry, undefined);
        } catch (cause) {
          this.#reportElementResult(element, entry, cause);
        }
      }),
      ...contexts.map(async (context) => {
        try {
          if (context.state === "suspended") await context.resume();
        } catch {
          // The state read below is the evidence; a rejected resume simply leaves it suspended.
        }
        for (const entry of this.#contexts) if (entry.context === context) entry.onStateChange();
      }),
    ]);
  }

  dispose(): void {
    for (const [element, entry] of this.#elements) {
      element.removeEventListener("playing", entry.onPlaying);
      entry.health.detach();
    }
    for (const entry of this.#contexts) entry.context.removeEventListener("statechange", entry.onStateChange);
    this.#elements.clear();
    this.#contexts.clear();
    this.#endTap();
  }

  #reportElementResult(element: PlaybackElement, entry: ElementEntry, result: unknown): void {
    if (this.#elements.get(element) !== entry) return;
    entry.health.played(result);
    if (result === undefined) entry.blocked = false;
    else if (autoplayRefusal(result) && element.paused) entry.blocked = true;
    else return;
    this.#publish();
  }

  #holdForTap(ms: number): void {
    clearTimeout(this.#tap);
    this.#tap = setTimeout(() => this.#endTap(), ms);
  }

  #endTap(): void {
    clearTimeout(this.#tap);
    this.#tap = undefined;
    this.#publish();
  }

  #publish(): void {
    const voices = [...this.#elements.values()].some((entry) => entry.blocked);
    this.#watchGestures(voices || this.#tap !== undefined || [...this.#contexts].some((entry) => entry.blocked));
    const blocked = voices || (this.#snapshot.blocked && this.#tap !== undefined);
    if (blocked === this.#snapshot.blocked) return;
    this.#snapshot = Object.freeze({ blocked });
    this.#options.changed();
  }

  #watchGestures(watch: boolean): void {
    const page = globalThis.document;
    if (!page) return;
    for (const gesture of GESTURES) {
      if (watch) page.addEventListener(gesture, this.#onGesture, { capture: true, passive: true });
      else page.removeEventListener(gesture, this.#onGesture, { capture: true });
    }
  }
}

function autoplayRefusal(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "name" in cause && cause.name === "NotAllowedError";
}
