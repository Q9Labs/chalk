import { expect, test } from "vitest";
import { holdScreenAwake, screenAwakeWhileInCall, type ScreenWakeLockEnvironment } from "./screen-wake-lock";

function fakeEnvironment(options: { readonly refuse?: boolean } = {}) {
  const listeners = new Set<() => void>();
  const sentinels: { released: boolean; release(): Promise<void> }[] = [];
  const environment = {
    document: {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.add(listener),
      removeEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.delete(listener),
    },
    wakeLock: {
      request: async () => {
        if (options.refuse) throw new DOMException("refused", "NotAllowedError");
        const sentinel = { released: false, release: async () => void (sentinel.released = true) };
        sentinels.push(sentinel);
        return sentinel;
      },
    },
  } satisfies ScreenWakeLockEnvironment;
  const setVisibility = (state: DocumentVisibilityState) => {
    environment.document.visibilityState = state;
    for (const listener of listeners) listener();
  };
  return { environment, sentinels, listeners, setVisibility };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("takes the lock again when the page returns, and lets go on release", async () => {
  const fake = fakeEnvironment();
  const release = holdScreenAwake(fake.environment);
  await settle();
  expect(fake.sentinels).toHaveLength(1);
  // The browser drops the lock when the page hides.
  fake.sentinels[0]!.released = true;
  fake.setVisibility("hidden");
  await settle();
  expect(fake.sentinels).toHaveLength(1);
  fake.setVisibility("visible");
  await settle();
  expect(fake.sentinels).toHaveLength(2);
  release();
  await settle();
  expect(fake.sentinels.every((sentinel) => sentinel.released)).toBe(true);
  expect(fake.listeners.size).toBe(0);
});

test("a lock granted after release is handed straight back", async () => {
  const fake = fakeEnvironment();
  const release = holdScreenAwake(fake.environment);
  release();
  await settle();
  expect(fake.sentinels.map((sentinel) => sentinel.released)).toEqual([true]);
});

test("a refused lock leaves the call running", async () => {
  const fake = fakeEnvironment({ refuse: true });
  const release = holdScreenAwake(fake.environment);
  await settle();
  expect(fake.sentinels).toHaveLength(0);
  release();
});

test("holds the screen from join until the call ends", () => {
  const holds: boolean[] = [];
  const awake = screenAwakeWhileInCall(() => {
    const index = holds.push(true) - 1;
    return () => void (holds[index] = false);
  });
  awake.follow("idle");
  expect(holds).toEqual([]);
  for (const state of ["joining", "live", "reconnecting", "live"] as const) awake.follow(state);
  expect(holds).toEqual([true]);
  awake.follow("leaving");
  expect(holds).toEqual([false]);
  awake.follow("joining");
  awake.follow("failed");
  awake.dispose();
  expect(holds).toEqual([false, false]);
});
