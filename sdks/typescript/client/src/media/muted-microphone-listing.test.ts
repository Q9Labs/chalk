import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { createSfuHarness, fakeStream, versionedPublicationID } from "./sfu.test.helpers";
import type { SFUPublication } from "./types";

const POLL_MS = 15_000;
const microphone: SFUPublication = { participantId: "participant-2", source: "microphone", publicationId: versionedPublicationID("connection-2", "0", "microphone") };
const screen: SFUPublication = { participantId: "participant-2", source: "screen", publicationId: versionedPublicationID("connection-2", "1", "screen") };

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }));
afterEach(() => vi.useRealTimers());

async function listener(...publications: readonly SFUPublication[]) {
  const h = createSfuHarness({ pollIntervalMs: POLL_MS }, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications };
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(100);
  await started;
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.client.getSnapshot().remoteTracks).toHaveLength(publications.length);
  const list = (...next: readonly SFUPublication[]) => void (h.transport.snapshot = { incarnation: 1, sequence: h.transport.snapshot.sequence + 1, publications: next });
  const syncShowsOff = (publication: SFUPublication) => h.client.remotePublicationsChanged([{ participantId: publication.participantId, source: publication.source, enabled: false, publicationId: null }]);
  const listingsDuring = async (milliseconds: number) => {
    const before = h.transport.listPublicationCalls;
    await vi.advanceTimersByTimeAsync(milliseconds);
    return h.transport.listPublicationCalls - before;
  };
  return { ...h, list, syncShowsOff, listingsDuring };
}

it("asks for the list once when somebody mutes, because a muted microphone stays listed", async () => {
  const call = await listener(microphone);
  call.list({ ...microphone, paused: true });
  call.syncShowsOff(microphone);
  expect(await call.listingsDuring(POLL_MS - 1000)).toBe(1);
  expect(call.client.getSnapshot().remoteTracks).toHaveLength(1);
});

it("asks again until the list shows a mute that Sync reported first", async () => {
  const call = await listener(microphone);
  call.syncShowsOff(microphone);
  await vi.advanceTimersByTimeAsync(250);
  call.list({ ...microphone, paused: true });
  expect(await call.listingsDuring(POLL_MS - 1000)).toBe(1);
});

it("still asks quickly for a stopped screen share while somebody else is muted", async () => {
  const other: SFUPublication = { ...microphone, participantId: "participant-3", publicationId: versionedPublicationID("connection-3", "0", "microphone") };
  const call = await listener(other, screen);
  call.list({ ...other, paused: true }, screen);
  call.syncShowsOff(screen);
  await vi.advanceTimersByTimeAsync(450);
  call.list({ ...other, paused: true });
  await vi.advanceTimersByTimeAsync(150);
  expect(call.client.getSnapshot().remoteTracks.map((track) => track.source)).toEqual(["microphone"]);
});
