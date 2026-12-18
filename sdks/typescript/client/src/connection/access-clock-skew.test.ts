import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseParsedAccessGrant, type AccessGrant } from "../access/grant";
import { ConnectionAccessService, makeConnectionAccessLayer } from "../access/manager";
import { createCoreTestPlatform } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";
import { MEDIA_PROVIDERS } from "../urls";
import { makeInjectedClockLayer } from "./clock-layer";

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LIFETIME_S = 300;

/** A grant as the API mints it: five-minute credentials stamped with the server's time, not the device's. */
function grantAt(serverMs: number, suffix: string): AccessGrant {
  const iat = Math.floor(serverMs / 1000);
  const exp = iat + LIFETIME_S;
  const expiresAt = new Date(exp * 1000).toISOString();
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  const credential = (aud: string) => `${encode({ alg: "EdDSA" })}.${encode({ aud, iat, nbf: iat, exp })}.${suffix}`;
  return {
    subject: { tenant_id: "tenant-1", space_id: "space-1", episode_id: "episode-1", participant_id: "participant-1", participant_generation: 1 },
    sync: { token: credential("chalk-sync"), expires_at: expiresAt },
    media: { token: credential("chalk-media"), expires_at: expiresAt, provider: MEDIA_PROVIDERS, client_payload: { connectionId: "connection-1", iceServers: [], episodeRef: "episode-1", capabilities: {} } },
  } as unknown as AccessGrant;
}

/**
 * `Date.now()` is the server's time here. The client's wall clock reads `behindMs()` earlier, and with `monotonic` the
 * client also has a monotonic clock that the wall clock's offset does not move.
 */
function callWithClockBehind(behindMs: () => number, monotonic = false) {
  const base = createCoreTestPlatform();
  const clock = { ...base.dependencies.clock, now: () => Date.now() - behindMs(), ...(monotonic ? { monotonic: () => Date.now() } : {}) };
  const platform = { ...base, dependencies: { ...base.dependencies, clock } };
  const requests: { readonly reason?: string; readonly atServerMs: number; readonly expiresAtServerMs: number | null }[] = [];
  let lastExpiry: number | null = null;
  const getAccess = async (request: { readonly reason?: string }) => {
    const serverMs = Date.now();
    requests.push({ reason: request.reason, atServerMs: serverMs, expiresAtServerMs: lastExpiry });
    lastExpiry = (Math.floor(serverMs / 1000) + LIFETIME_S) * 1000;
    return grantAt(serverMs, String(requests.length));
  };
  const client = createSpaceClientForPlatform({ space: "test", getAccess }, platform);
  return { client, requests };
}

/** Runs the call for three access lifetimes and reports each refresh that came too late, and how the call ended up. */
async function renewalsOver15Minutes(test: ReturnType<typeof callWithClockBehind>, during: () => Promise<void> = async () => {}) {
  try {
    await test.client.join({ microphone: false, camera: false });
    await during();
    for (let elapsed = 0; elapsed < 3 * LIFETIME_S * 1000; elapsed += 10_000) await vi.advanceTimersByTimeAsync(10_000);
    const refreshes = test.requests.slice(1);
    const late = refreshes.filter((refresh) => refresh.reason !== "refresh" || refresh.atServerMs >= (refresh.expiresAtServerMs ?? 0));
    return { renewals: refreshes.length, late, status: test.client.getSnapshot().connection.status };
  } finally {
    test.client.dispose();
  }
}
const renewedInTime = { late: [], status: "live" };

describe("a device clock behind the server", () => {
  // A teacher's Windows clock ran 281 s slow. Timed on it, every refresh came four minutes after the server closed the
  // call, so the media session dropped every five or six minutes and the screen share with it.
  it.each([0, 281_000, -120_000])("renews access before the server's expiry when the clock is off by %i ms", async (behindMs) => {
    const result = await renewalsOver15Minutes(callWithClockBehind(() => behindMs));
    expect(result).toMatchObject(renewedInTime);
    expect(result.renewals).toBeGreaterThanOrEqual(3);
  });

  it.each([false, true])("renews access before the server's expiry when the clock is off by 281 s and has a monotonic clock: %s", async (monotonic) => {
    const result = await renewalsOver15Minutes(callWithClockBehind(() => 281_000, monotonic));
    expect(result).toMatchObject(renewedInTime);
    expect(result.renewals).toBeGreaterThanOrEqual(3);
  });

  // The offset counted from when a grant was asked for holds only while the wall clock stays put; a clock set back
  // mid-call needs the monotonic clock.
  it("renews access before the server's expiry when the clock is set back 281 s during the call", async () => {
    let behindMs = 0;
    const result = await renewalsOver15Minutes(
      callWithClockBehind(() => behindMs, true),
      async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        behindMs = 281_000;
      },
    );
    expect(result).toMatchObject(renewedInTime);
    expect(result.renewals).toBeGreaterThanOrEqual(3);
  });
});

describe("a device clock ahead of the server", () => {
  // On the device's clock a fresh five-minute grant looks almost spent, or already expired.
  it.each([
    ["4.5 min", 270_000],
    ["10 min", 600_000],
  ])("joins and renews once per access lifetime when the clock is %s fast", async (_, aheadMs) => {
    const result = await renewalsOver15Minutes(callWithClockBehind(() => -aheadMs, true));
    expect(result).toMatchObject(renewedInTime);
    expect(result.renewals).toBeGreaterThanOrEqual(3);
    expect(result.renewals).toBeLessThanOrEqual(5);
  });
});

/** How long a fresh grant is taken to hold, at once and after `change`, on a device whose wall clock is `aheadMs` off. */
async function accessLeft(aheadMs: number, change: (device: { aheadMs: number; asleepMs: number }) => void) {
  const { clock } = createCoreTestPlatform().dependencies;
  const device = { aheadMs, asleepMs: 0 };
  const deviceClock = makeInjectedClockLayer({ ...clock, now: () => Date.now() + device.aheadMs, monotonic: () => Date.now() - device.asleepMs });
  return Effect.gen(function* () {
    const access = yield* ConnectionAccessService;
    yield* access.initialize();
    const atFirst = yield* access.millisecondsUntilExpiry;
    vi.setSystemTime(Date.now() + 60_000);
    change(device);
    return [atFirst, yield* access.millisecondsUntilExpiry];
  }).pipe(Effect.provide(makeConnectionAccessLayer(() => Effect.sync(() => parseParsedAccessGrant(grantAt(Date.now(), "1"))))), Effect.provide(deviceClock), Effect.runPromise);
}

// A browser's monotonic clock may stand still while a laptop sleeps, so only the wall clock shows that the access ran out.
it.each([0, 600_000])("counts a sleep the monotonic clock missed, on a clock that is %i ms fast", async (aheadMs) => {
  vi.setSystemTime(1_800_000_000_000);
  const left = await accessLeft(aheadMs, (device) => {
    vi.setSystemTime(Date.now() + 3_600_000);
    device.asleepMs = 3_600_000;
  });
  expect(left).toEqual([LIFETIME_S * 1000, 0]);
});

// Access that reads as expired replaces the media connection, and a screen share loses its marks with it.
it("keeps access that still holds when a slow clock is corrected during the call", async () => {
  vi.setSystemTime(1_800_000_000_000);
  const left = await accessLeft(-281_000, (device) => {
    device.aheadMs = 0;
  });
  expect(left).toEqual([LIFETIME_S * 1000, LIFETIME_S * 1000 - 60_000]);
});
