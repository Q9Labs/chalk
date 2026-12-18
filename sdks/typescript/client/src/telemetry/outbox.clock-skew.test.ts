import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelemetryOutbox } from "./outbox";
import { createTestTelemetryPlatform } from "./outbox.test.helpers";
import type { TelemetryCredential, TelemetryJournal } from "./types";

const SERVER_MS = Date.UTC(2026, 11, 18);
const LIFETIME_S = 300;
const MINUTE = 60_000;

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }));
afterEach(() => vi.useRealTimers());

/** A credential the server mints now: its claims and its `expiresAt` are the server's time, whatever the device clock says. */
function minted(serverMs: number): TelemetryCredential {
  const iat = Math.floor(serverMs / 1000);
  const exp = iat + LIFETIME_S;
  return { tenantId: "tenant", subject: "tenant/episode/participant", token: `header.${btoa(JSON.stringify({ iat, exp }))}.signature`, expiresAt: exp * 1000 };
}

function memoryJournal(): TelemetryJournal {
  const texts = new Map<string, string>();
  return { list: () => [...texts.keys()], load: (id) => texts.get(id) ?? null, save: (id, text) => (texts.set(id, text), true), remove: (id) => void texts.delete(id) };
}

function outboxOn(journal?: TelemetryJournal) {
  const test = createTestTelemetryPlatform({ now: () => performance.now(), ...(journal ? { journal } : {}) });
  const outbox = new TelemetryOutbox({ platform: { ...test.platform, uuid: () => crypto.randomUUID() }, endpoint: () => "https://api.test/telemetry", random: () => 0.5, liveSources: new Set() });
  return { ...test, outbox };
}

describe.each([
  ["5 minutes fast", 5 * MINUTE],
  ["5 minutes slow", -5 * MINUTE],
])("on a device clock %s", (_name, skewMs) => {
  beforeEach(() => vi.setSystemTime(SERVER_MS + skewMs));

  it("sends under a credential for as long as the server takes it, and no longer", async () => {
    const test = outboxOn();
    const credential = minted(SERVER_MS);
    test.outbox.bind({ current: () => credential, refresh: async () => undefined });
    test.outbox.record({ type: "connection_failed", code: "media_failed" });
    await vi.advanceTimersByTimeAsync(LIFETIME_S * 1000 - 10_000);
    expect(test.accepted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(11_000);
    const sent = test.requests.length;
    test.outbox.record({ type: "connection_failed", code: "media_failed" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.requests).toHaveLength(sent);
  });

  it.each([
    ["within the credential's lifetime sends what the dead page held", 60_000, 1],
    ["after the credential lapsed sends nothing", LIFETIME_S * 1000 + 1000, 0],
  ])("a reload %s", async (_case, awayMs, accepted) => {
    const journal = memoryJournal();
    const dead = outboxOn(journal);
    dead.state.online = false;
    const credential = minted(SERVER_MS);
    dead.outbox.bind({ current: () => credential, refresh: async () => undefined });
    dead.outbox.record({ type: "connection_failed", code: "media_failed" });
    await vi.advanceTimersByTimeAsync(awayMs);

    const next = outboxOn(journal);
    await vi.advanceTimersByTimeAsync(5000);
    expect(next.accepted.filter((event) => "type" in event && event.type === "connection_failed")).toHaveLength(accepted);
  });
});
