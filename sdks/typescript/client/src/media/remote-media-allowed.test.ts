import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { createSfuHarness, FakeTrack, fakeStream, versionedPublicationID } from "./sfu.test.helpers";

const microphone = { participantId: "participant-2", source: "microphone" as const, publicationId: versionedPublicationID("connection-2", "0", "microphone") };

function harness() {
  const h = createSfuHarness({}, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [microphone] };
  const advertised = [{ ...microphone, enabled: true }];
  const pulls = () => h.transport.addInputs.filter((input) => input.tracks.some((track) => track.location === "remote")).length;
  return { ...h, advertised, pulls };
}

it("publishes but pulls nothing while the role may not see and hear the others", async () => {
  const h = harness();
  h.client.remoteMediaAllowedChanged(false);
  await h.client.start(fakeStream(new FakeTrack("microphone", "audio")));
  h.client.remotePublicationsChanged(h.advertised);
  await h.client.refreshRemotePublications();
  expect(h.pulls()).toBe(0);
  expect(h.client.getSnapshot().remoteTracks).toEqual([]);
  expect(h.transport.localPublications.size).toBe(1);
});

// The API lists only the seat's own publications while the role may not receive, each time under a higher sequence.
it("drops what it receives when the role loses it, and pulls again when the role gets it back", async () => {
  const h = harness();
  await h.client.start(fakeStream(new FakeTrack("microphone", "audio")));
  await vi.waitFor(() => expect(h.client.getSnapshot().remoteTracks).toHaveLength(1));
  h.transport.snapshot = { incarnation: 1, sequence: 2, publications: [] };
  h.client.remoteMediaAllowedChanged(false);
  await vi.waitFor(() => expect(h.client.getSnapshot().remoteTracks).toEqual([]));
  const before = h.pulls();
  h.transport.snapshot = { incarnation: 1, sequence: 3, publications: [microphone] };
  h.client.remoteMediaAllowedChanged(true);
  await vi.waitFor(() => expect(h.client.getSnapshot().remoteTracks).toHaveLength(1));
  expect(h.pulls()).toBe(before + 1);
});
