import { expect, it } from "vitest";
import { CHALK_SDK_VERSION } from "../version";
import { createTestTelemetryPlatform } from "./outbox.test.helpers";
import { TelemetryOutbox } from "./outbox";

async function firstEvent(build?: ConstructorParameters<typeof TelemetryOutbox>[0]["build"]) {
  const harness = createTestTelemetryPlatform();
  const outbox = new TelemetryOutbox({ platform: harness.platform, endpoint: (tenantId) => `https://api.test/v1/tenants/${tenantId}/telemetry`, random: () => 0.5, liveSources: new Set(), ...(build ? { build } : {}) });
  outbox.bind({ current: () => ({ tenantId: "tenant", subject: "tenant/episode/participant", token: "token", expiresAt: Date.now() + 3_600_000 }), refresh: async () => undefined });
  outbox.obs.fact("obs.clock_jump", { jump_ms: 1 });
  await outbox.flush();
  return harness.accepted[0];
}

// No client set a build, so 0 of 6,889 production telemetry rows on 10 Dec said which SDK sent them.
it("stamps the SDK version on every event", async () => {
  expect(await firstEvent()).toMatchObject({ sdk_version: CHALK_SDK_VERSION, platform: "web" });
});

it("keeps the SDK version when a native host names its platform and app version", async () => {
  expect(await firstEvent({ platform: "android", app_version: "3.0.8" })).toMatchObject({ sdk_version: CHALK_SDK_VERSION, platform: "android", app_version: "3.0.8" });
});
