import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAccessGrant, parseParsedAccessGrant } from "../access/grant";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createTestOutbox } from "../telemetry/outbox.test.helpers";
import { legacyOf } from "../telemetry/queue";
import { ConnectionLifecycleService, makeConnectionLifecycleLayer } from "./lifecycle";
import { reportedNetworkType } from "./network-type";
import { callEndReason, telemetryCredential } from "./telemetry";

const facts = { removedByHost: false, episodeEndConfirmed: false, episodeEndReason: undefined, timedOut: false } as const;

describe("callEndReason", () => {
  it("calls the end Sync reports as maximum_duration a time limit", () => {
    expect(callEndReason("live", "left", { ...facts, episodeEndConfirmed: true, episodeEndReason: "maximum_duration" })).toBe("time_limit");
  });
});

describe("the telemetry credential of a grant", () => {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  const token = (audience: string) => `${encode({ alg: "EdDSA" })}.${encode({ aud: audience })}.signature`;
  const withTelemetry = (telemetry: unknown) => {
    const base: Record<string, unknown> = { ...opaqueAccessGrant(1) };
    return { ...base, telemetry };
  };

  it("is preferred over the media token, for the same subject", () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const grant = parseParsedAccessGrant(withTelemetry({ token: token("chalk-telemetry"), expires_at: expiresAt }));
    expect(telemetryCredential(grant)).toEqual({ tenantId: "tenant-1", subject: "tenant-1/episode-1/participant-1", token: token("chalk-telemetry"), expiresAt: Date.parse(expiresAt) });
  });

  it("survives the opaque envelope the access manager passes around", () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const grant = parseParsedAccessGrant(parseAccessGrant(withTelemetry({ token: token("chalk-telemetry"), expires_at: expiresAt })));
    expect(grant.telemetry).toEqual({ token: token("chalk-telemetry"), expiresAt });
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["of another audience", { token: token("chalk-media"), expires_at: new Date().toISOString() }],
    ["without a date", { token: token("chalk-telemetry") }],
  ])("falls back to the media token when it is %s, and the grant still parses", (_name, telemetry) => {
    const grant = parseParsedAccessGrant(withTelemetry(telemetry));
    expect(grant.telemetry).toBeUndefined();
    expect(telemetryCredential(grant)?.token).toBe(grant.media.token);
  });
});

describe("a call tells the server how it ended", () => {
  const run = async (exercise: (lifecycle: Effect.Success<ReturnType<typeof lifecycleOf>>, outbox: ReturnType<typeof createTestOutbox>) => Effect.Effect<void, unknown>) => {
    const platform = createCoreTestPlatform();
    const telemetry = createTestOutbox({ bound: false });
    const layer = makeConnectionLifecycleLayer({
      apiBaseURL: "https://api.chalk.test",
      syncURL: "wss://sync.chalk.test/v1/sync",
      access: async () => parseParsedAccessGrant(opaqueAccessGrant(1)),
      dependencies: { ...platform.dependencies, telemetry: telemetry.outbox },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* exercise(yield* lifecycleOf(), telemetry);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    return telemetry;
  };
  const endings = (telemetry: ReturnType<typeof createTestOutbox>) => telemetry.accepted.filter((event) => event.name === "client.call_ended").map((event) => event.end_reason);

  it("says left after a leave", async () => {
    const telemetry = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        yield* lifecycle.leave();
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(endings(telemetry)).toEqual(["left"]);
  });

  it("says who started the leave: the person, the app's code, or the app closing the client", async () => {
    const initiators = (telemetry: ReturnType<typeof createTestOutbox>) => telemetry.accepted.filter((event) => event.name === "client.call_ended").map((event) => event.leave_initiator);
    const pressed = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        yield* lifecycle.leave("user");
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(initiators(pressed)).toEqual(["user"]);
    const coded = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        yield* lifecycle.leave();
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(initiators(coded)).toEqual(["app"]);
    const closed = await run((lifecycle) => lifecycle.join());
    await closed.outbox.flush();
    expect(initiators(closed)).toEqual(["close"]);
  });

  it("says whether the page was visible, hidden or exiting when the leave started, on the end and on the leaving step", async () => {
    const leaves = (telemetry: ReturnType<typeof createTestOutbox>) => [
      ...telemetry.accepted.filter((event) => event.name === "client.call_ended" && event.end_reason === "left").map((event) => `${event.leave_initiator}/${event.page_state}`),
      ...telemetry.accepted.map(legacyOf).flatMap((event) => (event?.type === "state_changed" && event.state === "leaving" ? [`leaving:${event.leave_initiator}/${event.page_state}`] : [])),
    ];
    const visible = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        yield* lifecycle.leave("user");
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(leaves(visible)).toEqual(["user/visible", "leaving:user/visible"]);
    const hidden = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        outbox.emit("hidden");
        yield* lifecycle.leave();
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(leaves(hidden)).toEqual(["app/hidden", "leaving:app/hidden"]);
    const exiting = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        outbox.emit("closing");
        outbox.emit("hidden");
        yield* lifecycle.leave();
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(leaves(exiting)).toEqual(["app/exiting", "leaving:app/exiting"]);
  });

  it("says page_closed when the page goes away in a call, and only then", async () => {
    const telemetry = await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        outbox.emit("closing");
        yield* lifecycle.join();
        outbox.emit("closing");
        yield* Effect.promise(() => outbox.outbox.flush());
      }),
    );
    expect(endings(telemetry)).toEqual(["page_closed", "left"]);
    expect(telemetry.requests.every((request) => request.send.keepalive)).toBe(true);
  });

  it("sends the end of a call at once on leave, with keepalive, without waiting for a timer or a flush", async () => {
    let sentAtLeave: readonly (string | undefined)[] = [];
    let keepalive = false;
    await run((lifecycle, outbox) =>
      Effect.gen(function* () {
        yield* lifecycle.join();
        yield* lifecycle.leave();
        const request = outbox.requests.find((candidate) => candidate.events.some((event) => event.name === "client.call_ended"));
        sentAtLeave = request?.events.map((event) => event.end_reason) ?? [];
        keepalive = request?.send.keepalive ?? false;
      }),
    );
    expect(sentAtLeave).toContain("left");
    expect(keepalive).toBe(true);
  });

  it("still says left when the client is disposed in a call, because the teardown records before telemetry closes", async () => {
    const telemetry = await run((lifecycle) => lifecycle.join());
    await telemetry.outbox.flush();
    expect(endings(telemetry)).toEqual(["left"]);
    expect(telemetry.accepted.map((event) => event.seq)).toEqual([...telemetry.accepted.keys()]);
  });
});

describe("a call reports how its media transport moved", () => {
  it("reports every state the transport reaches during the join, not only the first", async () => {
    const platform = createCoreTestPlatform();
    const telemetry = createTestOutbox({ bound: false });
    const layer = makeConnectionLifecycleLayer({
      apiBaseURL: "https://api.chalk.test",
      syncURL: "wss://sync.chalk.test/v1/sync",
      access: async () => parseParsedAccessGrant(opaqueAccessGrant(1)),
      dependencies: { ...platform.dependencies, telemetry: telemetry.outbox },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* lifecycleOf()).join();
        yield* Effect.promise(() => telemetry.outbox.flush());
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    expect(telemetry.accepted.filter((event) => event.type === "media_state").map((event) => event.phase)).toEqual(["idle", "live"]);
  });
});

describe("a call reports ICE transitions and the reported network type", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports each ICE state the transport reaches, even when several arrive before the lifecycle's queue runs", async () => {
    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    const platform = createCoreTestPlatform();
    const telemetry = createTestOutbox({ bound: false });
    const layer = makeConnectionLifecycleLayer({
      apiBaseURL: "https://api.chalk.test",
      syncURL: "wss://sync.chalk.test/v1/sync",
      access: async () => parseParsedAccessGrant(opaqueAccessGrant(1)),
      dependencies: { ...platform.dependencies, telemetry: telemetry.outbox },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* lifecycleOf()).join();
        for (const ice of ["checking", "connected"] as const) {
          platform.media.emit({ ...platform.media.getSnapshot(), connection: { phase: "live", peerConnectionState: "connecting", iceConnectionState: ice } });
        }
        yield* Effect.promise(() => telemetry.outbox.flush());
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    const states = telemetry.accepted.filter((event) => event.type === "media_state");
    expect(states.map((event) => event.ice_state)).toEqual([undefined, undefined, "checking", "connected"]);
    expect(states.at(-1)?.network_type).toBe("wifi");
  });

  it.each([
    ["wifi", "wifi"],
    ["cellular", "cellular"],
    ["a value the API does not define", undefined],
  ])("reads %s from the Network Information API", (reported, expected) => {
    vi.stubGlobal("navigator", { connection: { type: reported } });
    expect(reportedNetworkType()).toBe(expected);
  });

  it("reports nothing where the platform has no Network Information API", () => {
    vi.stubGlobal("navigator", {});
    expect(reportedNetworkType()).toBeUndefined();
    vi.stubGlobal("navigator", { connection: { effectiveType: "4g" } });
    expect(reportedNetworkType()).toBeUndefined();
  });
});

function lifecycleOf() {
  return Effect.service(ConnectionLifecycleService);
}
