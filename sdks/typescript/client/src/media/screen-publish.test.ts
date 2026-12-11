import { expect, it } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { createSfuHarness, FakeTrack, fakeStream } from "./sfu.test.helpers";

it("caps a screen share at 1.2 Mbps and 15 fps in one stream", async () => {
  const h = createSfuHarness({}, (autoConnect) => new FakePeerConnection(autoConnect));
  await h.client.start(fakeStream());
  h.client.prepareLocalTrack("screen", new FakeTrack("screen", "video") as unknown as MediaStreamTrack);
  await expect(h.client.setLocalPublicationTarget({ operationId: "screen-start", participantId: "participant-1", source: "screen", enabled: true })).resolves.toEqual({ outcome: "confirmed", errorCode: null });
  const init = h.peers[0].transceiverInits.find((candidate) => candidate.direction === "sendonly");
  expect(init?.sendEncodings).toEqual([{ maxBitrate: 1_200_000, maxFramerate: 15 }]);
});
