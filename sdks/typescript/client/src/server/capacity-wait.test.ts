import { expect, it } from "vitest";

import { createChalkServerClient } from "./index.js";

// A call waiting for room needs the server's wait, so the server SDK hands it back at once with that wait instead of
// spending its quick retries, and an app server can pass it to the browser that waits.
it("returns a capacity wait at once with the wait the API asked for", async () => {
  let requests = 0;
  const fetch: typeof globalThis.fetch = async () => {
    requests++;
    return Response.json({ error: { code: "media.capacity_wait", message: "Room for this call is starting" } }, { status: 503, headers: { "Retry-After": "12" } });
  };
  const client = createChalkServerClient({ apiKey: "test-key", tenantId: "tenant-1", apiBaseURL: "https://api.test", fetch });
  await expect(client.episodes.create("space-1", {}, { idempotencyKey: "start-1" })).rejects.toMatchObject({ code: "media.capacity_wait", status: 503, retryAfterMs: 12000 });
  expect(requests).toBe(1);
});
