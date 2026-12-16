import type { SpaceClient, SpaceSnapshot } from "@q9labsai/chalk-client";
import { beforeEach, expect, it, vi } from "vitest";
import { watchReactionSounds } from "./reaction-sounds";
import { releaseSounds } from "./sounds";

const played = vi.hoisted(() => [] as unknown[]);

// expo-audio is the native boundary: count which asset each play starts.
vi.mock("expo-audio", () => ({
  createAudioPlayer: (source: unknown) => ({ seekTo: async () => undefined, play: () => played.push(source), remove: () => undefined }),
}));

type Reaction = { readonly eventId: string; readonly participantId: string };

function fakeClient(status: string, active: readonly Reaction[]) {
  const listeners = new Set<() => void>();
  let snapshot = { connection: { status }, reactions: { active }, self: { participantId: "me" } } as unknown as SpaceSnapshot;
  const client = { getSnapshot: () => snapshot, subscribe: (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener)) } as unknown as SpaceClient;
  const update = (change: { readonly status?: string; readonly active?: readonly Reaction[] }) => {
    snapshot = { ...snapshot, connection: change.status ? { status: change.status } : snapshot.connection, reactions: change.active ? { active: change.active } : snapshot.reactions } as SpaceSnapshot;
    for (const listener of listeners) listener();
  };
  return { client, update, listeners };
}

beforeEach(() => {
  releaseSounds();
  played.length = 0;
});

it("sounds once for someone else's new reactions, never for your own or ones already showing", () => {
  const old = { eventId: "old", participantId: "ana" };
  const mine = { eventId: "mine", participantId: "me" };
  const { client, update } = fakeClient("live", [old]);
  watchReactionSounds(client, () => true);
  expect(played).toHaveLength(0);

  update({ active: [old, mine] });
  expect(played).toHaveLength(0);

  update({ active: [old, mine, { eventId: "new-1", participantId: "ana" }, { eventId: "new-2", participantId: "bo" }] });
  expect(played).toHaveLength(1);
});

it("stays quiet for reactions present when the call goes live, when Sounds is off, and after unsubscribing", () => {
  const first = { eventId: "during-reconnect", participantId: "ana" };
  const { client, update, listeners } = fakeClient("connecting", []);
  let enabled = false;
  const stop = watchReactionSounds(client, () => enabled);
  update({ status: "live", active: [first] });
  update({ active: [first, { eventId: "later", participantId: "ana" }] });
  expect(played).toHaveLength(0);

  enabled = true;
  stop();
  expect(listeners.size).toBe(0);
  update({ active: [first, { eventId: "after-stop", participantId: "ana" }] });
  expect(played).toHaveLength(0);
});
