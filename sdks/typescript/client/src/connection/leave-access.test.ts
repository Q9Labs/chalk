import { Effect, Exit, Fiber } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseParsedAccessGrant } from "../access/grant";
import { ConnectionLifecycleService, makeConnectionLifecycleLayer } from "./lifecycle";
import { createSpaceClientForPlatform } from "../space-client/space-client";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import type { AccessContext } from "../access/context";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => vi.unstubAllGlobals());

// A host answers getAccess by seating the person, so a request after Leave opens a seat nobody uses.
it("asks the app for access only to join: media, Sync and telemetry calls after Leave fail without asking", async () => {
  const platform = createCoreTestPlatform();
  const requests: AccessContext["reason"][] = [];
  const tokens: { media?: () => unknown; refreshMedia?: (signal: AbortSignal) => unknown; sync?: () => unknown } = {};
  const client = createSpaceClientForPlatform(
    {
      space: "leave-access-proof",
      getAccess: async (request) => {
        requests.push(request.reason);
        return opaqueAccessGrant(1);
      },
    },
    {
      dependencies: {
        ...platform.dependencies,
        createMediaClient: (input) => {
          tokens.media = input.credential;
          tokens.refreshMedia = input.refreshCredential;
          return platform.dependencies.createMediaClient(input);
        },
        createSyncClient: (input) => {
          tokens.sync = input.token;
          return platform.dependencies.createSyncClient(input);
        },
        cancelPendingAdmission: async () => false,
      },
    },
  );
  try {
    await client.join({ microphone: false, camera: false });
    await client.leave();
    expect(client.getSnapshot().connection.status).toBe("left");

    await expect(Promise.resolve().then(() => tokens.media?.())).rejects.toThrow();
    await expect(Promise.resolve().then(() => tokens.refreshMedia?.(new AbortController().signal))).rejects.toThrow();
    await expect(Promise.resolve().then(() => tokens.sync?.())).rejects.toThrow();
    expect(requests).toEqual(["join"]);

    await client.join({ microphone: false, camera: false });
    expect(requests).toEqual(["join", "join"]);
  } finally {
    await client.leave().catch(() => undefined);
    client.dispose();
  }
});

it("does not ask the app for access when a request in flight across Leave comes back rejected", async () => {
  const platform = createCoreTestPlatform();
  let asked = 0;
  const layer = makeConnectionLifecycleLayer({
    apiBaseURL: "https://api.chalk.test",
    syncURL: "wss://sync.chalk.test/v1/sync",
    access: async () => {
      asked++;
      return parseParsedAccessGrant(opaqueAccessGrant(1));
    },
    dependencies: { ...platform.dependencies, cancelPendingAdmission: async () => false },
  });
  const released = Promise.withResolvers<void>();
  await Effect.runPromise(
    Effect.gen(function* () {
      const lifecycle = yield* Effect.service(ConnectionLifecycleService);
      yield* lifecycle.join();
      // An attachment download the server answers 401 once the participant has left.
      const pending = yield* Effect.forkChild(lifecycle.runPortCommand(() => Effect.promise(() => released.promise).pipe(Effect.andThen(Effect.fail({ code: "access.invalid" })))).pipe(Effect.exit));
      yield* lifecycle.leave();
      released.resolve();
      expect(Exit.isFailure(yield* Fiber.join(pending))).toBe(true);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  expect(asked).toBe(1);
});
