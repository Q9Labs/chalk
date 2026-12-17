import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessGrant } from "../access/grant";
import { createCoreTestPlatform } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";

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
    media: { token: credential("chalk-media"), expires_at: expiresAt, provider: "chalk_sfu", client_payload: { connectionId: "connection-1", iceServers: [], episodeRef: "episode-1", capabilities: {} } },
  } as unknown as AccessGrant;
}

function callWithClockBehindBy(skewMs: number) {
  const platform = createCoreTestPlatform();
  const requests: { readonly reason?: string; readonly atServerMs: number; readonly expiresAtServerMs: number | null }[] = [];
  let lastExpiry: number | null = null;
  const getAccess = async (request: { readonly reason?: string }) => {
    const serverMs = Date.now() + skewMs;
    requests.push({ reason: request.reason, atServerMs: serverMs, expiresAtServerMs: lastExpiry });
    lastExpiry = (Math.floor(serverMs / 1000) + LIFETIME_S) * 1000;
    return grantAt(serverMs, String(requests.length));
  };
  const client = createSpaceClientForPlatform({ space: "test", getAccess }, platform);
  return { client, requests };
}

describe("a device clock behind the server", () => {
  // A teacher's Windows clock ran 281 s slow. Timed on it, every refresh came four minutes after the server closed the
  // call, so the media session dropped every five or six minutes and the screen share with it.
  it.each([0, 281_000, -120_000])("renews access before the server's expiry when the clock is off by %i ms", async (behindMs) => {
    const test = callWithClockBehindBy(behindMs);
    try {
      await test.client.join({ microphone: false, camera: false });
      for (let elapsed = 0; elapsed < 3 * LIFETIME_S * 1000; elapsed += 10_000) await vi.advanceTimersByTimeAsync(10_000);
      const refreshes = test.requests.slice(1);
      expect(refreshes.length).toBeGreaterThanOrEqual(3);
      for (const refresh of refreshes) {
        expect(refresh.reason).toBe("refresh");
        expect(refresh.atServerMs).toBeLessThan(refresh.expiresAtServerMs ?? 0);
      }
      expect(test.client.getSnapshot().connection.status).toBe("live");
    } finally {
      test.client.dispose();
    }
  });
});
