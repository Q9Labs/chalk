import { Effect, Fiber } from "effect";
import { expect, it, vi } from "vitest";
import { AccessGrantError, parseParsedAccessGrant } from "../access/grant";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createTestOutbox } from "../telemetry/outbox.test.helpers";
import { ConnectionLifecycleService, makeConnectionLifecycleLayer } from "./lifecycle";

type Lifecycle = Effect.Success<typeof ConnectionLifecycleService.asEffect extends () => infer E ? E : never>;

/**
 * Runs a lifecycle whose access answers only when `grant` settles, so a test can give the join up while it waits.
 * `atAccess` waits until the join has reached that step, instead of guessing how long the join takes to get there.
 */
async function run(exercise: (lifecycle: Lifecycle, grant: PromiseWithResolvers<void>, atAccess: Effect.Effect<void>) => Effect.Effect<void, unknown>, refuse = false) {
  const platform = createCoreTestPlatform();
  const telemetry = createTestOutbox({ bound: false });
  const facts: { readonly name: string; readonly fields: Record<string, unknown>; flushed: boolean }[] = [];
  const fact = telemetry.outbox.obs.fact.bind(telemetry.outbox.obs);
  vi.spyOn(telemetry.outbox.obs, "fact").mockImplementation((name, fields) => {
    facts.push({ name, fields: fields as Record<string, unknown>, flushed: false });
    fact(name, fields);
  });
  const flush = telemetry.outbox.flush.bind(telemetry.outbox);
  vi.spyOn(telemetry.outbox, "flush").mockImplementation(() => {
    for (const recorded of facts) recorded.flushed = true;
    return flush();
  });
  const grant = Promise.withResolvers<void>();
  const accessCalled = Promise.withResolvers<void>();
  const layer = makeConnectionLifecycleLayer({
    apiBaseURL: "https://api.chalk.test",
    syncURL: "wss://sync.chalk.test/v1/sync",
    access: async () => {
      accessCalled.resolve();
      await grant.promise;
      if (refuse) throw new AccessGrantError("Access was refused", { status: 403 });
      return parseParsedAccessGrant(opaqueAccessGrant(1));
    },
    dependencies: { ...platform.dependencies, telemetry: telemetry.outbox },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* exercise(
        yield* Effect.service(ConnectionLifecycleService),
        grant,
        Effect.promise(() => accessCalled.promise),
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  return facts.filter((recorded) => recorded.name === "client.join_abandoned");
}

it("sends who gave up a join, why and at which step, at once and without waiting for a flush", async () => {
  const telemetry = await run((lifecycle, grant, atAccess) =>
    Effect.gen(function* () {
      const joining = yield* Effect.forkChild(lifecycle.join().pipe(Effect.ignore));
      yield* atAccess;
      yield* lifecycle.leave("user");
      grant.resolve();
      yield* Fiber.await(joining);
    }),
  );
  const [recorded, ...rest] = telemetry;
  expect(rest).toEqual([]);
  expect(recorded?.flushed).toBe(true);
  const event = recorded?.fields;
  expect(event).toMatchObject({ abandon_reason: "leave", leave_initiator: "user", join_step: "access_initialize", client_session_id: expect.any(String) });
  expect(event?.join_elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(event).not.toHaveProperty("code");
});

it("names the host closing the client mid-join", async () => {
  const closed = await run((lifecycle, _grant, atAccess) => Effect.forkChild(lifecycle.join().pipe(Effect.ignore)).pipe(Effect.andThen(atAccess)));
  expect(closed.map((recorded) => recorded.fields)).toMatchObject([{ abandon_reason: "close", leave_initiator: "close", join_step: "access_initialize" }]);
});

it("names the failure when the join fails on its own", async () => {
  const telemetry = await run(
    (lifecycle, grant) =>
      Effect.gen(function* () {
        grant.resolve();
        yield* lifecycle.join().pipe(Effect.ignore);
      }),
    true,
  );
  const event = telemetry[0]?.fields;
  expect(telemetry[0]?.flushed).toBe(true);
  expect(event).toMatchObject({ abandon_reason: "failed", join_step: "access_initialize", code: expect.any(String) });
  expect(event).not.toHaveProperty("leave_initiator");
});

it("records nothing for a join that goes live", async () => {
  const telemetry = await run((lifecycle, grant) =>
    Effect.gen(function* () {
      grant.resolve();
      yield* lifecycle.join();
      yield* lifecycle.leave();
    }),
  );
  expect(telemetry).toEqual([]);
});
