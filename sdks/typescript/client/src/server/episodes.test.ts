import { describe, expect, it } from "vitest";

import { episodePath, exampleServer, spacePath, tenantPath } from "./server-test-helpers.js";

describe("Episodes", () => {
  it("lists Episodes with pagination", async () => {
    const { client, expectRequest } = exampleServer(200, { episodes: [] });
    expect((await client.episodes.list("space/1", { cursor: "cursor+1", pageSize: 5 })).episodes).toEqual([]);
    await expectRequest("GET", `${spacePath}/episodes?cursor=cursor%2B1&page_size=5`);
  });

  it("gets an Episode", async () => {
    const { client, expectRequest } = exampleServer(200, { id: "episode-1", status: "ended" });
    expect((await client.episodes.get("space/1", "episode-1")).status).toBe("ended");
    await expectRequest("GET", episodePath);
  });

  it("lists live Episodes for the requested Spaces", async () => {
    const { client, expectRequest } = exampleServer(200, { spaces: [{ space_id: "space/1", live_episode: null }] });
    expect((await client.episodes.listLive({ spaceIds: ["space/1", "space-2"] })).spaces).toHaveLength(1);
    await expectRequest("GET", `${tenantPath}/live-episodes?space_ids=space%2F1%2Cspace-2`);
  });

  it("gets Episode attendance", async () => {
    const { client, expectRequest } = exampleServer(200, { episode_id: "episode-1", participants: [] });
    expect((await client.episodes.attendance("space/1", "episode-1")).participants).toEqual([]);
    await expectRequest("GET", `${episodePath}/attendance`);
  });

  it("gets Episode focus", async () => {
    const { client, expectRequest } = exampleServer(200, { episode_id: "episode-1", participants: [], allow_windows: [] });
    expect((await client.episodes.focus("space/1", "episode-1")).allow_windows).toEqual([]);
    await expectRequest("GET", `${episodePath}/focus`);
  });

  it("gets Episode talk time", async () => {
    const { client, expectRequest } = exampleServer(200, { episode_id: "episode-1", status: "available" });
    expect((await client.episodes.talkTime("space/1", "episode-1")).status).toBe("available");
    await expectRequest("GET", `${episodePath}/talk-time`);
  });

  it("sets the Episode deadline with the caller's idempotency key", async () => {
    const { client, expectRequest } = exampleServer(202, { episode_id: "episode-1", status: "active" });
    const deadlineAt = "2030-01-01T10:00:00Z";
    const idempotency = { idempotencyKey: "episode-deadline-1" };
    expect((await client.episodes.setDeadline("space/1", "episode-1", { deadlineAt }, idempotency)).status).toBe("active");
    await expectRequest("POST", `${episodePath}/deadline`, { deadline_at: deadlineAt }, { "Idempotency-Key": idempotency.idempotencyKey });
  });
});
