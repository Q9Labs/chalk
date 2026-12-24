import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionSyncFactoryInput } from "./dependencies";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A joined call whose Sync turns away one socket a second. It gives the seconds at which the call asks its host for access. */
async function callWithRefusingSync() {
  const platform = createCoreTestPlatform();
  let now = 1_000_000;
  let requests = 0;
  let sync: ConnectionSyncFactoryInput | undefined;
  const client = createSpaceClientForPlatform(
    {
      space: "space-1",
      getAccess: async () => opaqueAccessGrant(++requests),
    },
    {
      dependencies: {
        ...platform.dependencies,
        clock: { ...platform.dependencies.clock, now: () => now },
        createSyncClient: (input) => {
          sync = input;
          return platform.dependencies.createSyncClient(input);
        },
      },
    },
  );
  await client.join({ microphone: false, camera: false });
  const askedAt = async (seconds: number) => {
    const asked: number[] = [];
    for (let second = 0; second < seconds; second++, now += 1000) {
      const before = requests;
      await sync!.token(true);
      if (requests > before) asked.push(second);
    }
    return asked;
  };
  return { client, askedAt, syncIsLive: () => platform.emitSync({ ...platform.sync.getSnapshot(), connection: { phase: "live" } }), dialAfterDrop: () => sync!.token(false), requests: () => requests };
}

it("asks the host less and less often while Sync keeps turning the call away", async () => {
  const call = await callWithRefusingSync();
  expect(await call.askedAt(120)).toEqual([0, 3, 12, 39, 66, 93]);
  call.client.dispose();
});

it.each([0, 1])("asks for a dead seat within 41 seconds of Sync working again after 5 minutes, with spread %i", async (spread) => {
  vi.mocked(Math.random).mockReturnValue(spread);
  const call = await callWithRefusingSync();
  await call.askedAt(300);
  // Sync works again, but it still turns this seat away because the seat is dead.
  expect((await call.askedAt(41)).length).toBeGreaterThan(0);
  call.client.dispose();
});

it("asks at once again after Sync was live", async () => {
  const call = await callWithRefusingSync();
  await call.askedAt(60);
  call.syncIsLive();
  await vi.waitFor(async () => expect(await call.askedAt(1)).toEqual([0]));
  expect(await call.askedAt(5)).toEqual([2]);
  call.client.dispose();
});

it("does not ask again for a dial after an ordinary drop", async () => {
  const call = await callWithRefusingSync();
  const joined = call.requests();
  await call.dialAfterDrop();
  expect(call.requests()).toBe(joined);
  call.client.dispose();
});

it("spreads the calls that dropped together", async () => {
  vi.mocked(Math.random).mockReturnValue(1);
  const call = await callWithRefusingSync();
  expect(await call.askedAt(60)).toEqual([0, 5, 19]);
  call.client.dispose();
});
