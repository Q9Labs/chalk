import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SFUError } from "../media";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";

beforeEach(() => void vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => void vi.unstubAllGlobals());

/** Joins while the SFU answers `goneStarts` media starts as a session it does not have. */
async function joinWithSessionGone(goneStarts: number) {
  const platform = createCoreTestPlatform();
  const reasons: string[] = [];
  let starts = 0;
  const client = createSpaceClientForPlatform(
    {
      space: "space-1",
      getAccess: async ({ reason }) => {
        reasons.push(reason);
        return opaqueAccessGrant(reasons.length);
      },
    },
    {
      dependencies: {
        ...platform.dependencies,
        cancelPendingAdmission: async () => false,
        createMediaClient: (input) => {
          const media = platform.dependencies.createMediaClient(input);
          const start: typeof media.start = async (...args) => {
            if (++starts <= goneStarts) throw new SFUError("Chalk SFU signaling failed with HTTP 404", "signaling_failed", { status: 404, retryableConnection: true });
            await media.start(...args);
          };
          return { ...media, start };
        },
      },
    },
  );
  const failure = await client.join({ microphone: false, camera: false }).then(
    () => null,
    (error: unknown) => error,
  );
  const { status } = client.getSnapshot().connection;
  client.dispose();
  return { failure, status, reasons };
}

// Two pages can hold one seat, and the SFU gives its session to the first that uses it. The other reads it as gone.
it("joins on new access when another page took the session it was given", async () => {
  expect(await joinWithSessionGone(1)).toEqual({ failure: null, status: "live", reasons: ["join", "retry"] });
});

it("asks once more and then says the join failed", async () => {
  const { failure, status, reasons } = await joinWithSessionGone(Number.POSITIVE_INFINITY);
  expect(failure).toMatchObject({ code: "connection.media_start_failed" });
  expect(status).toBe("failed");
  expect(reasons).toEqual(["join", "retry"]);
});
