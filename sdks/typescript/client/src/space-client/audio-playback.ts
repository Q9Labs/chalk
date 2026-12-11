export type AudioPlaybackSlice = {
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
const GESTURES = ["pointerdown", "pointerup", "keydown"] as const;

/**
 * Browser output evidence for the call's audio elements and AudioContexts.
 * While the browser blocks playback, the person's next tap, click or key anywhere on the page resumes it, as the toast button does.
 */
export class AudioPlayback {
  readonly #options: AudioPlaybackOptions;
  readonly #elements = new Map<PlaybackElement, ElementEntry>();
  readonly #contexts = new Set<ContextEntry>();
  #snapshot: AudioPlaybackSlice = UNBLOCKED;
  readonly #onGesture = () => void this.resume();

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
    this.#publish();
  }

  #reportElementResult(element: PlaybackElement, entry: ElementEntry, result: unknown): void {
    if (this.#elements.get(element) !== entry) return;
    entry.health.played(result);
    if (result === undefined) entry.blocked = false;
    else if (autoplayRefusal(result) && element.paused) entry.blocked = true;
    else return;
    this.#publish();
  }

  #publish(): void {
    const blocked = [...this.#elements.values()].some((entry) => entry.blocked) || [...this.#contexts].some((entry) => entry.blocked);
    if (blocked === this.#snapshot.blocked) return;
    this.#snapshot = Object.freeze({ blocked });
    this.#watchGestures(blocked);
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
