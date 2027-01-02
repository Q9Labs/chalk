import { expect, it } from "vitest";
import { createHeldMedia } from "./held-media";

const WINDOW_MS = 10_000;

/** Media that stayed live for a minute, and whose connection a renewed access grant is now replacing. */
function replacing() {
  let now = 1_000_000;
  const held = createHeldMedia(() => now);
  const observe = (phase: "live" | "recovering", windowMs?: number) => {
    now += windowMs ?? 0;
    held.observe({ connection: { phase }, callStats: windowMs === undefined ? undefined : [{ window_ms: windowMs }] } as unknown as Parameters<typeof held.observe>[0]);
  };
  for (let window = 0; window < 6; window += 1) observe("live", WINDOW_MS);
  const before = now;
  held.renewing();
  return { observe, held: () => held.since(before) };
}

it("counts media as held through the swap of its connection", () => {
  const media = replacing();
  media.observe("recovering");
  media.observe("recovering", WINDOW_MS);
  media.observe("live");
  expect(media.held()).toBe(true);
});

it("does not count media as held when the computer slept during the swap", () => {
  const media = replacing();
  media.observe("recovering");
  media.observe("recovering", 50_000);
  media.observe("live");
  expect(media.held()).toBe(false);
});
