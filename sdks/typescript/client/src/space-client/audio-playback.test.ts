import { afterEach, expect, it, vi } from "vitest";
import { AudioPlayback } from "./audio-playback";

afterEach(() => vi.unstubAllGlobals());

const refusal = () => new DOMException("play() failed because the user didn't interact with the document first.", "NotAllowedError");

/** An audio element the browser refuses to play until `allow` is called, and a page that counts its listeners. */
function blockedCall() {
  const page = new EventTarget();
  const listening = new Set<string>();
  const add = page.addEventListener.bind(page);
  const remove = page.removeEventListener.bind(page);
  page.addEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    listening.add(type);
    add(type, listener, options);
  };
  page.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    listening.delete(type);
    remove(type, listener, options);
  };
  vi.stubGlobal("document", page);
  let allowed = false;
  const attempts = { count: 0 };
  const element = Object.assign(new EventTarget(), {
    paused: true,
    play: async () => {
      attempts.count++;
      if (!allowed) throw refusal();
      element.paused = false;
    },
  }) as unknown as HTMLAudioElement & { paused: boolean };
  const playback = new AudioPlayback({ observeElement: () => ({ played: () => undefined, detach: () => undefined }), changed: () => undefined });
  const observation = playback.observeElement({} as MediaStreamTrack, element);
  observation.played(refusal());
  return { page, listening, element, attempts, playback, allow: () => (allowed = true) };
}

it("resumes blocked call audio on the person's first tap or key anywhere, then stops listening", async () => {
  const { page, listening, element, attempts, playback, allow } = blockedCall();
  expect(playback.snapshot.blocked).toBe(true);
  expect([...listening].sort()).toEqual(["click", "keydown", "pointerdown", "pointerup"]);

  // A gesture the browser does not count yet leaves the audio blocked and the listeners in place.
  page.dispatchEvent(new Event("pointerdown"));
  await vi.waitFor(() => expect(attempts.count).toBe(1));
  expect(playback.snapshot.blocked).toBe(true);

  allow();
  page.dispatchEvent(new Event("keydown"));
  await vi.waitFor(() => expect(playback.snapshot.blocked).toBe(false));
  expect(element.paused).toBe(false);
  expect(listening.size).toBe(0);
  page.dispatchEvent(new Event("pointerdown"));
  expect(attempts.count).toBe(2);
});

it("removes the gesture listeners when the call closes while audio is still blocked", () => {
  const { listening, playback } = blockedCall();
  expect(listening.size).toBe(4);
  playback.dispose();
  expect(listening.size).toBe(0);
});

// The "Sound is off" notice covers a tile. Were it gone before the tap's click, the click would open that tile's Pin sheet.
it("stays blocked until the click of the tap that brought the sound back is over", async () => {
  const { page, element, playback, allow } = blockedCall();
  allow();
  page.dispatchEvent(new Event("pointerup"));
  await vi.waitFor(() => expect(element.paused).toBe(false));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(playback.snapshot.blocked).toBe(true);

  let duringClick: boolean | undefined;
  page.addEventListener("click", () => (duringClick = playback.snapshot.blocked));
  page.dispatchEvent(new Event("click"));
  expect(duringClick).toBe(true);
  await vi.waitFor(() => expect(playback.snapshot.blocked).toBe(false), { timeout: 100 });
});

it("reports the sound back soon after a tap that never becomes a click", async () => {
  const { page, playback, allow } = blockedCall();
  allow();
  page.dispatchEvent(new Event("pointerup"));
  await vi.waitFor(() => expect(playback.snapshot.blocked).toBe(false));
});

it("resumes a silenced chime on the next tap without ever reporting the sound as off", async () => {
  const page = new EventTarget();
  vi.stubGlobal("document", page);
  const reported: boolean[] = [];
  const playback: AudioPlayback = new AudioPlayback({
    observeElement: () => ({ played: () => undefined, detach: () => undefined }),
    changed: () => reported.push(playback.snapshot.blocked),
  });
  const context = Object.assign(new EventTarget(), {
    state: "suspended",
    resume: async () => {
      context.state = "running";
      context.dispatchEvent(new Event("statechange"));
    },
  });
  playback.observeAudioContext(context as unknown as AudioContext);
  expect(playback.snapshot.blocked).toBe(false);

  page.dispatchEvent(new Event("pointerup"));
  await vi.waitFor(() => expect(context.state).toBe("running"));
  expect(reported).not.toContain(true);
});
