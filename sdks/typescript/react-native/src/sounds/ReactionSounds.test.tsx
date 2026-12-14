import type { SpaceClient, SpaceSnapshot } from "@q9labsai/chalk-client";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import { ChalkProvider } from "../context/space-client-context";
import { PreferencesProvider } from "../frame/preferences";
import { ReactionSounds } from "./ReactionSounds";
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
  const update = (change: { readonly status?: string; readonly active?: readonly Reaction[] }) =>
    act(() => {
      snapshot = { ...snapshot, connection: change.status ? { status: change.status } : snapshot.connection, reactions: change.active ? { active: change.active } : snapshot.reactions } as SpaceSnapshot;
      for (const listener of listeners) listener();
    });
  return { client, update };
}

function render(client: SpaceClient, soundsEnabled: boolean): ReactTestRenderer {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <ChalkProvider client={client}>
        <PreferencesProvider soundsEnabled={soundsEnabled}>{() => <ReactionSounds />}</PreferencesProvider>
      </ChalkProvider>,
    );
  });
  if (!renderer) throw new Error("ReactionSounds did not render");
  return renderer;
}

beforeEach(() => {
  releaseSounds();
  played.length = 0;
});

it("sounds once for someone else's new reactions, never for your own or ones already showing", () => {
  const old = { eventId: "old", participantId: "ana" };
  const mine = { eventId: "mine", participantId: "me" };
  const { client, update } = fakeClient("live", [old]);
  render(client, true);
  expect(played).toHaveLength(0);

  update({ active: [old, mine] });
  expect(played).toHaveLength(0);

  update({ active: [old, mine, { eventId: "new-1", participantId: "ana" }, { eventId: "new-2", participantId: "bo" }] });
  expect(played).toHaveLength(1);
});

it("stays quiet for reactions present when the call goes live, and when Sounds is off", () => {
  const { client, update } = fakeClient("connecting", []);
  render(client, false);
  update({ status: "live", active: [{ eventId: "during-reconnect", participantId: "ana" }] });
  update({
    active: [
      { eventId: "during-reconnect", participantId: "ana" },
      { eventId: "later", participantId: "ana" },
    ],
  });
  expect(played).toHaveLength(0);
});
