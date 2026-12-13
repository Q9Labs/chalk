import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
