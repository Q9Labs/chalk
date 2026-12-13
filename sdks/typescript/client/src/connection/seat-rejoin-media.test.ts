import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stream, track } from "../space-client/capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => vi.unstubAllGlobals());

// A lost seat means minutes without contact, and after a long drop nothing sends again until the person taps.
it("rejoins a lost seat with the microphone and camera off, capturing neither", async () => {
  const base = createCoreTestPlatform();
  const captures: MediaStreamConstraints[] = [];
  const getUserMedia = async (constraints: MediaStreamConstraints) => {
    captures.push(constraints);
    return stream([...(constraints.audio ? [track("audio")] : []), ...(constraints.video ? [track("video")] : [])]);
  };
  const started: string[][] = [];
  const start = base.dependencies.createMediaClient;
  const createMediaClient: typeof start = (input) => {
    const media = start(input);
    return {
      ...media,
      start: async (initial, ...rest) => {
        started.push((initial?.getTracks() ?? []).map((sent) => sent.kind));
        await media.start(initial, ...rest);
      },
    };
  };
  const dependencies = { ...base.dependencies, createMediaClient, getSeatLapsed: async () => true, mediaDevices: { ...base.dependencies.mediaDevices, getUserMedia } };
  const client = createSpaceClientForPlatform({ space: "test", getAccess: async () => opaqueAccessGrant(1) }, { ...base, dependencies });
  try {
    await client.join({ microphone: true, camera: true });
    expect(started).toEqual([["audio", "video"]]);
    const capturedAtJoin = captures.length;

    base.emitSync({ ...base.sync.getSnapshot(), connection: { ...base.sync.getSnapshot().connection, phase: "terminal", terminalReason: "participant_inactive" } });
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await vi.waitFor(() => expect(client.getSnapshot().connection.status).toBe("live"));

    expect(started[1]).toEqual([]);
    expect(captures).toHaveLength(capturedAtJoin);
  } finally {
    client.dispose();
  }
});
