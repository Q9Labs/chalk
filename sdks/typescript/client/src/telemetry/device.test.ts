import { afterEach, describe, expect, it, vi } from "vitest";
import { TelemetryOutbox } from "./outbox";
import { createTestTelemetryPlatform } from "./outbox.test.helpers";
import { createWebTelemetryPlatform } from "./web-platform";

const MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Sends one event through an outbox whose platform declares the device a browser with these facts detects, and returns the batch it posted. */
async function batchFrom(environment: { readonly userAgent: string; readonly maxTouchPoints: number }) {
  vi.stubGlobal("navigator", { ...environment, onLine: true });
  const harness = createTestTelemetryPlatform();
  const device = createWebTelemetryPlatform().device;
  const outbox = new TelemetryOutbox({ platform: { ...harness.platform, ...(device ? { device } : {}) }, endpoint: (tenantId) => `https://api.test/v1/tenants/${tenantId}/telemetry`, random: () => 0.5, liveSources: new Set() });
  outbox.bind({ current: () => ({ tenantId: "tenant", subject: "tenant/episode/participant", token: "token", expiresAt: Date.now() + 3_600_000 }), refresh: async () => undefined });
  outbox.record({ type: "space_join_span", outcome: "started" });
  await outbox.flush();
  outbox.dispose();
  return harness.requests[0]?.body;
}

describe("the device a batch declares", () => {
  it("says ipad for iPadOS Safari, whose User-Agent says Mac and only its touch screen tells it apart", async () => {
    expect(await batchFrom({ userAgent: MAC_SAFARI, maxTouchPoints: 5 })).toMatchObject({ version: 2, device: "ipad" });
  });

  it("says mac for Safari on a Mac", async () => {
    expect(await batchFrom({ userAgent: MAC_SAFARI, maxTouchPoints: 0 })).toMatchObject({ device: "mac" });
  });

  it("leaves the field out when the browser names nothing it recognises", async () => {
    expect(await batchFrom({ userAgent: "curl/8.0", maxTouchPoints: 0 })).not.toHaveProperty("device");
  });
});
