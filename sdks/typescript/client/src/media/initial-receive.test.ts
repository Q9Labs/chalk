import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { createSfuHarness, FakeTrack, fakeStream, versionedPublicationID } from "./sfu.test.helpers";

const remote = (source: "microphone" | "camera") => ({ participantId: "participant-2", source, publicationId: versionedPublicationID("connection-2", source === "microphone" ? "0" : "1", source) });

// A join receives while Sync decides what it may publish. On a 2G link remote video in that window starves the publish past its
// deadline (https://github.com/Q9Labs/chalk/issues/1980), so only audio is pulled before the join's own tracks publish.
it("pulls remote audio before the join publishes and remote video only after", async () => {
  const h = createSfuHarness({}, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [remote("microphone"), remote("camera")] };
  const pulledNames = () => h.transport.addInputs.flatMap((input) => input.tracks.filter((track) => track.location === "remote").map((track) => track.trackName));
  let beforePublish: string[] = [];
  await h.client.start(fakeStream(new FakeTrack("microphone", "audio")), async () => {
    await vi.waitFor(() => expect(pulledNames()).toContain("microphone"));
    await h.client.refreshRemotePublications();
    beforePublish = pulledNames();
    return fakeStream(new FakeTrack("microphone", "audio"));
  });
  expect(beforePublish).toEqual(["microphone"]);
  await vi.waitFor(() => expect(pulledNames()).toEqual(["microphone", "camera"]));
  expect(
    h.client
      .getSnapshot()
      .remoteTracks.map((track) => track.source)
      .sort(),
  ).toEqual(["camera", "microphone"]);
});
