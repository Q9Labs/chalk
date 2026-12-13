import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionSyncClient } from "./dependencies";
import { stream, track } from "../space-client/capture.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => vi.unstubAllGlobals());

it.each([0, 1, 3])("coalesces join() calls %i ms apart onto one join attempt", async (gap) => {
  const platform = createCoreTestPlatform();
  let joins = 0;
  const grant = Promise.withResolvers<void>();
  const client = createSpaceClientForPlatform(
    {
      space: "single-flight-proof",
      getAccess: async (request) => {
        if (request.reason === "join") joins += 1;
        await grant.promise; // holds the first attempt in flight while the second call arrives
        return opaqueAccessGrant(1);
      },
    },
    { dependencies: { ...platform.dependencies, cancelPendingAdmission: async () => false } },
  );
  try {
    const first = client.join({ microphone: false, camera: false });
    if (gap) await new Promise((resolve) => setTimeout(resolve, gap));
    const second = client.join({ microphone: false, camera: false });
    grant.resolve();
    await Promise.all([first, second]);
    expect(joins).toBe(1);
  } finally {
    await client.leave().catch(() => undefined);
  }
});

const mediaClient = (onMicrophone: (enabled: boolean) => void, getAccess?: () => Promise<void>) => {
  const platform = createCoreTestPlatform();
  const microphone = track("audio");
  const setMicrophoneEnabled: ConnectionSyncClient["setMicrophoneEnabled"] = async (enabled) => {
    onMicrophone(enabled);
    return { operationId: "microphone", name: "set_microphone_enabled", serverOutcome: "satisfied", mediaPlaneOutcome: "satisfied" };
  };
  const client = createSpaceClientForPlatform(
    { space: "single-flight-media", getAccess: async () => (await getAccess?.(), opaqueAccessGrant(1)) },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        mediaDevices: { getUserMedia: async () => stream([microphone]), releaseTrack: (released) => released.stop() },
        createSyncClient: () => ({ ...platform.sync, setMicrophoneEnabled, offReasonNegotiated: () => true, link: { proof: () => ({ wall: 0, mono: 0, suspends: 0 }), longSince: () => false } }),
      },
    },
  );
  return { client, microphone };
};

it("a repeat join() on a live call leaves its media alone", async () => {
  const { client, microphone } = mediaClient(() => {});
  try {
    await client.join({ microphone: true, camera: false });
    await vi.waitFor(() => expect(microphone.enabled).toBe(true));
    await client.join({ microphone: false, camera: false });
    expect(microphone.enabled).toBe(true);
    expect(client.getSnapshot().connection.status).toBe("live");
  } finally {
    client.dispose();
  }
});

it("a duplicate join({ microphone: true }) while access is pending still asks Sync for the microphone", async () => {
  const targets: boolean[] = [];
  const access = Promise.withResolvers<void>();
  let calls = 0;
  const { client } = mediaClient(
    (enabled) => targets.push(enabled),
    () => (++calls === 1 ? access.promise : Promise.resolve()),
  );
  try {
    const first = client.join({ microphone: true, camera: false });
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = client.join({ microphone: true, camera: false });
    access.resolve();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(targets).toEqual([true]));
  } finally {
    client.dispose();
  }
});
