import { describe, expect, it } from "vitest";

import { episodePath, exampleServer, spacePath, tenantPath } from "./server-test-helpers.js";

describe("Episodes", () => {
  it("creates an Episode with a country hint for placement", async () => {
    const { client, expectRequest } = exampleServer(201, { id: "episode-1", status: "active" });
    expect((await client.episodes.create("space/1", { metadata: { lesson: 1 }, country: "SA" }, { idempotencyKey: "create-1" })).id).toBe("episode-1");
    await expectRequest("POST", `${spacePath}/episodes`, { metadata: { lesson: 1 }, country: "SA" }, { "Idempotency-Key": "create-1" });
  });

  it("leaves country off the wire when the caller gives none", async () => {
    const { client, expectRequest } = exampleServer(201, { id: "episode-1", status: "active" });
    expect((await client.episodes.create("space/1", { metadata: { lesson: 1 } }, { idempotencyKey: "create-1" })).id).toBe("episode-1");
    await expectRequest("POST", `${spacePath}/episodes`, { metadata: { lesson: 1 } }, { "Idempotency-Key": "create-1" });
  });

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

describe("Episode chat", () => {
  it("lists an Episode's chat messages with pagination", async () => {
    const { client, expectRequest } = exampleServer(200, { episode_id: "episode-1", messages: [], pagination: { page_size: 5, next_cursor: null, has_more: false } });
    expect((await client.chat.listMessages("space/1", "episode-1", { cursor: "cursor+1", pageSize: 5 })).pagination.has_more).toBe(false);
    await expectRequest("GET", `${episodePath}/chat/messages?cursor=cursor%2B1&page_size=5`);
  });

  it("creates a download URL for a shared file", async () => {
    const { client, expectRequest } = exampleServer(200, { method: "GET", url: "https://download.test/file", signed_at: "2030-01-01T10:00:00Z", expires_at: "2030-01-01T10:01:00Z", signed_headers: {} });
    expect((await client.chat.createAttachmentDownloadURL("space/1", "episode-1", "attachment/1", { expiresInSeconds: 60 })).url).toBe("https://download.test/file");
    await expectRequest("POST", `${episodePath}/chat/attachments/attachment%2F1/download-url`, { expires_in_seconds: 60 });
  });

  it("reports an expired file with its stable code", async () => {
    const { client } = exampleServer(410, { error: { code: "chat.attachment_expired" } });
    await expect(client.chat.createAttachmentDownloadURL("space/1", "episode-1", "attachment-1", { expiresInSeconds: 60 })).rejects.toMatchObject({ name: "ChalkAPIError", status: 410, code: "chat.attachment_expired", retryable: false });
  });
});
