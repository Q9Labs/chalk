import { afterEach, expect, it, vi } from "vitest";
import { Effect, Schema } from "effect";
import { createChalkEffectClient, TenantIdSchema } from "@q9labsai/chalk-client/effect";
import { configuration } from "./config";
import { seal, writeCookie } from "./cookies";
import { writeOwnerSeat } from "./owner-seats";
import { ownerAccess } from "./owner-access";
import type { Identity } from "./identity";
import webhookEvent from "../../../contract/webhooks/v1/event.schema.json";

afterEach(() => vi.restoreAllMocks());

const mediaProvider = "chalk_sfu";

function testEnv() {
  return configuration({
    CHALK_ENVIRONMENT: "test",
    CHALK_API_ORIGIN: "https://engine.example.test",
    DASHBOARD_ORIGIN: "https://dashboard.example.test",
    GOOGLE_CLIENT_ID: "google",
    GOOGLE_CLIENT_SECRET: "secret",
    APPLE_SERVICES_ID: "apple",
    APPLE_TEAM_ID: "team",
    APPLE_KEY_ID: "key",
    APPLE_PRIVATE_KEY: "key",
    SESSION_SECRET: "a-session-secret-with-at-least-32-characters",
    DASHBOARD_SERVICE_TOKEN: "service",
    DASHBOARD_IDENTITY_PROVIDER: "fixture",
  });
}

type SeatIds = { readonly spaceId: string; readonly episodeId: string; readonly participantId: string; readonly siblingId: string };

/** A request carrying this tab's seat (generation 1) and a newer sibling tab's seat (generation 2), as the cookies hold them after a sibling join. */
async function requestWithSeats(env: ReturnType<typeof testEnv>, identity: Identity, { spaceId, episodeId, participantId, siblingId }: SeatIds) {
  const seat = (id: string, generation: number) => seal({ userId: identity.userId, sessionId: identity.sessionId, spaceId, episodeId, participantId: id, generation, expiresAt: identity.expiresAt }, env.SESSION_SECRET, "owner-seat");
  const cookie = new Response();
  writeCookie(cookie, env, `seat_${spaceId}_${participantId}`, await seat(participantId, 1));
  const sibling = await seat(siblingId, 2);
  writeCookie(cookie, env, `seat_${spaceId}_${siblingId}`, sibling);
  writeCookie(cookie, env, `seat_${spaceId}`, sibling);
  return new Request(env.DASHBOARD_ORIGIN, {
    headers: {
      Cookie: cookie.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    },
  });
}

it.each([false, true])("refreshes this tab's seat after a sibling join, recovering supersession once (recovery also superseded: %s)", async (recoveryFails) => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-22T14:00:00Z"));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const env = testEnv();
  const tenantId = Schema.decodeUnknownSync(TenantIdSchema)("11111111-1111-4111-8111-111111111111");
  const spaceId = "22222222-2222-4222-8222-222222222222";
  const episodeId = "33333333-3333-4333-8333-333333333333";
  const participantId = "44444444-4444-4444-8444-444444444444";
  const identity: Identity = { provider: "google", userId: "owner", sessionId: "session", name: "Owner", email: "owner@example.test", avatarUrl: null, expiresAt: Date.now() + 60000 };
  const siblingId = "55555555-5555-4555-8555-555555555555";
  const request = await requestWithSeats(env, identity, { spaceId, episodeId, participantId, siblingId });
  const access = {
    subject: { tenant_id: tenantId, space_id: spaceId, episode_id: episodeId, participant_id: participantId, participant_generation: 1 },
    sync: { token: "sync", expires_at: "2026-10-22T15:00:00Z" },
    media: { token: "recovered", expires_at: "2026-10-22T15:00:00Z", provider: mediaProvider, client_payload: { connectionId: "replacement" } },
  };
  const payloads: unknown[] = [];
  const api = await Effect.runPromise(
    createChalkEffectClient({
      baseUrl: env.CHALK_API_ORIGIN,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.includes(siblingId)) return Response.json({ error: { code: "media_token.subject_mismatch", message: "Media token does not match the requested participant" } }, { status: 403 });
        if (request.method === "GET")
          return Response.json({
            id: episodeId,
            tenant_id: tenantId,
            space_id: spaceId,
            status: "active",
            config_snapshot: { maximum_episode_duration_seconds: 86400 },
            metadata: {},
            created_at: "2026-10-22T14:00:00Z",
            started_at: "2026-10-22T14:00:00Z",
            updated_at: "2026-10-22T14:00:00Z",
            deadline_at: "2026-10-22T15:00:00Z",
            deadline_generation: 1,
          });
        payloads.push(await request.json());
        const failed = payloads.length === 1 || recoveryFails;
        return Response.json(failed ? { error: { code: "participant.connection_superseded", message: "Superseded" } } : access, { status: failed ? 409 : 201 });
      },
    }),
  );
  const result = ownerAccess(request, env, { api, tenantId, dashboardOrigin: env.DASHBOARD_ORIGIN, mcpUrl: "https://api.example.test/mcp" }, identity, { action: "refresh-access", spaceId, joinKey: participantId, currentMediaToken: "lost-response-old-token" });
  if (recoveryFails) await expect(result).rejects.toMatchObject({ status: 409 });
  else expect(await (await result).json()).toEqual({ access, ownerSeat: expect.any(String), deadlineCeiling: "2026-10-23T14:00:00.000Z" });
  expect(payloads).toEqual([
    { participant_generation: 1, replace_media_connection: false, current_media_token: "lost-response-old-token" },
    { participant_generation: 1, replace_media_connection: true },
  ]);
});

it("keeps renewing an owner's seat past the deadline it was sealed under, once the call was extended", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-22T14:58:00Z"));
  const env = testEnv();
  const tenantId = Schema.decodeUnknownSync(TenantIdSchema)(ids.tenantId);
  const participantId = "44444444-4444-4444-8444-444444444444";
  const identity: Identity = { provider: "google", userId: "owner", sessionId: "session", name: "Owner", email: "owner@example.test", avatarUrl: null, expiresAt: Date.parse("2026-10-22T20:00:00Z") };
  let deadline = "2026-10-22T15:00:00Z";
  const api = await Effect.runPromise(
    createChalkEffectClient({
      baseUrl: env.CHALK_API_ORIGIN,
      fetch: async (input, init) => {
        if (new Request(input, init).method === "GET")
          return Response.json({
            id: ids.episodeId,
            tenant_id: tenantId,
            space_id: ids.spaceId,
            status: "active",
            config_snapshot: { maximum_episode_duration_seconds: 86400 },
            metadata: {},
            created_at: "2026-10-22T14:00:00Z",
            started_at: "2026-10-22T14:00:00Z",
            updated_at: "2026-10-22T14:00:00Z",
            deadline_at: deadline,
            deadline_generation: 1,
          });
        const expires_at = new Date(Date.now() + 300_000).toISOString();
        return Response.json(
          {
            subject: { tenant_id: tenantId, space_id: ids.spaceId, episode_id: ids.episodeId, participant_id: participantId, participant_generation: 1 },
            sync: { token: "sync", expires_at },
            media: { token: "media", expires_at, provider: mediaProvider, client_payload: { connectionId: "connection" } },
          },
          { status: 201 },
        );
      },
    }),
  );
  const engine = { api, tenantId, dashboardOrigin: env.DASHBOARD_ORIGIN, mcpUrl: "https://api.example.test/mcp" };
  const request = await requestWithSeats(env, identity, { ...ids, participantId, siblingId: "55555555-5555-4555-8555-555555555555" });
  const refresh = { action: "refresh-access", spaceId: ids.spaceId, joinKey: participantId, currentMediaToken: "media" } as const;
  const { ownerSeat } = (await (await ownerAccess(request, env, engine, identity, refresh)).json()) as { ownerSeat: string };

  // The host adds time after that renewal, and the next one falls after the old deadline.
  deadline = "2026-10-22T15:30:00Z";
  clock.mockReturnValue(Date.parse("2026-10-22T15:02:00Z"));
  expect((await ownerAccess(request, env, engine, identity, { ...refresh, ownerSeat })).status).toBe(200);
});

const ids = { tenantId: "11111111-1111-4111-8111-111111111111", spaceId: "22222222-2222-4222-8222-222222222222", episodeId: "33333333-3333-4333-8333-333333333333" } as const;
// The previous release derived this version 5 seat for the same owner, Space, Episode and join key.
const previousSeat = "a7171b1f-41ff-5db7-bf34-8f2252159a14";
const reloadedKey = "66666666-6666-4666-8666-666666666666";
const stopped = () => Response.json({ error: { code: "service.unavailable", message: "Stopped after admission" } }, { status: 503 });
const refusedReplay = () => Response.json({ error: { code: "request.idempotency_conflict", message: "Idempotency-Key was reused with a different request" } }, { status: 409 });
const admitted = (participantId: string, status: "joining" | "active") =>
  Response.json(
    {
      lifecycle_intent: { created_at: "2026-10-22T14:00:00Z", id: "88888888-8888-4888-8888-888888888888", intent_name: "participant_joined", request_key: reloadedKey, status: status === "active" ? "completed" : "pending" },
      participant: { capabilities: [], episode_id: ids.episodeId, generation: 2, id: participantId, role: "owner", space_id: ids.spaceId, status, tenant_id: ids.tenantId },
      access: {
        subject: { tenant_id: ids.tenantId, space_id: ids.spaceId, episode_id: ids.episodeId, participant_id: participantId, participant_generation: 2 },
        sync: { token: "sync", expires_at: "2026-10-22T15:00:00Z" },
        media: { token: "media", expires_at: "2026-10-22T15:00:00Z", provider: mediaProvider, client_payload: { connectionId: "resumed" } },
      },
    },
    { status: 201 },
  );

/** An owner join against an engine whose admission endpoint answers with `admit`; `seats` records each admission's participant id. */
async function ownerJoin(admit: (participantId: string) => Response) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-22T14:00:00Z"));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const env = testEnv();
  const tenantId = Schema.decodeUnknownSync(TenantIdSchema)(ids.tenantId);
  const identity: Identity = { provider: "google", userId: "owner", sessionId: "session", name: "Owner", email: "owner@example.test", avatarUrl: null, expiresAt: Date.now() + 60000 };
  const seats: string[] = [];
  const names: string[] = [];
  const api = await Effect.runPromise(
    createChalkEffectClient({
      baseUrl: env.CHALK_API_ORIGIN,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (path.endsWith("/entrance")) return Response.json({ prepared: true });
        if (path.endsWith("/live-episodes")) return Response.json({ spaces: [{ space_id: ids.spaceId, live_episode: { episode_id: ids.episodeId, participant_count: 1, participants: [] } }] });
        if (request.method === "GET")
          return Response.json({
            id: ids.episodeId,
            tenant_id: ids.tenantId,
            space_id: ids.spaceId,
            status: "active",
            config_snapshot: { maximum_episode_duration_seconds: 86400 },
            metadata: {},
            created_at: "2026-10-22T14:00:00Z",
            started_at: "2026-10-22T14:00:00Z",
            updated_at: "2026-10-22T14:00:00Z",
            deadline_at: "2026-10-22T15:00:00Z",
            deadline_generation: 1,
          });
        const { participant_id, name } = (await request.json()) as { participant_id: string; name: string };
        seats.push(participant_id);
        names.push(name);
        return admit(participant_id);
      },
    }),
  );
  const engine = { api, tenantId, dashboardOrigin: env.DASHBOARD_ORIGIN, mcpUrl: "https://api.example.test/mcp" };
  const join = (idempotencyKey: string, request = new Request(env.DASHBOARD_ORIGIN)) => ownerAccess(request, env, engine, identity, { action: "join", spaceId: ids.spaceId, idempotencyKey });
  return { seats, names, env, join };
}

it("gives a joining owner a seat id that participant webhooks can carry, the same one for a retried join", async () => {
  const { seats, join } = await ownerJoin(stopped);
  // Only the admission requests' seat ids matter here, so each join stops after them.
  for (const key of [reloadedKey, reloadedKey, "77777777-7777-4777-8777-777777777777"]) await expect(join(key)).rejects.toMatchObject({ status: 502 });

  // Sync encodes participant.joined and participant.left with this pattern; a seat id outside it failed the owner's join.
  const webhookUuid = new RegExp(webhookEvent.$defs.uuid.pattern);
  expect(webhookEvent.$defs.participantObject.properties.id.$ref).toBe("#/$defs/uuid");
  expect(seats).toHaveLength(3);
  for (const seat of seats) expect(seat).toMatch(webhookUuid);
  expect(seats[1]).toBe(seats[0]);
  expect(seats[2]).not.toBe(seats[0]);
});

it("resumes a seat the previous release joined when its tab reloads with the same join key", async () => {
  const { seats, join } = await ownerJoin((participantId) => (participantId === previousSeat ? admitted(participantId, "active") : refusedReplay()));
  const response = await join(reloadedKey);

  expect(((await response.json()) as { access: { subject: { participant_id: string } } }).access.subject.participant_id).toBe(previousSeat);
  expect(seats).toHaveLength(2);
  expect(seats[0]).toMatch(new RegExp(webhookEvent.$defs.uuid.pattern));
  expect(seats[1]).toBe(previousSeat);
});

it("sends a reload whose previous-release seat never joined back for a fresh join key", async () => {
  const { seats, join } = await ownerJoin((participantId) => (participantId === previousSeat ? admitted(participantId, "joining") : refusedReplay()));

  // The dashboard rotates its join key on this code, and the fresh key gets a version 4 seat.
  await expect(join(reloadedKey)).rejects.toMatchObject({ status: 409, code: "participant_not_active" });
  expect(seats).toEqual([expect.stringMatching(new RegExp(webhookEvent.$defs.uuid.pattern)), previousSeat]);
});

it("joins an owner under the call name they chose in the dashboard, and their sign-in name otherwise", async () => {
  const { names, env, join } = await ownerJoin(stopped);
  const chosen = new Response();
  writeCookie(chosen, env, "call_name", await seal({ owner: "google:owner", name: "Hasan" }, env.SESSION_SECRET, "call_name"));
  const withChoice = new Request(env.DASHBOARD_ORIGIN, { headers: { Cookie: chosen.headers.getSetCookie()[0]!.split(";")[0]! } });
  await expect(join(reloadedKey)).rejects.toMatchObject({ status: 502 });
  await expect(join(reloadedKey, withChoice)).rejects.toMatchObject({ status: 502 });
  expect(names).toEqual(["Owner", "Hasan"]);
});

it("replays a join key under the name it was admitted with, even after Settings changed the call name", async () => {
  const { names, env, join } = await ownerJoin(stopped);
  const owner: Identity = { provider: "google", userId: "owner", sessionId: "session", name: "Owner", email: "owner@example.test", avatarUrl: null, expiresAt: Date.now() + 60000 };
  const cookies = new Response();
  writeCookie(cookies, env, "call_name", await seal({ owner: "google:owner", name: "Hasan" }, env.SESSION_SECRET, "call_name"));
  await writeOwnerSeat(new Request(env.DASHBOARD_ORIGIN), cookies, env, owner, { userId: "owner", sessionId: "session", spaceId: ids.spaceId, episodeId: ids.episodeId, participantId: previousSeat, generation: 1, expiresAt: Date.now() + 60000, joinKey: reloadedKey, name: "Ada" });
  const request = new Request(env.DASHBOARD_ORIGIN, {
    headers: {
      Cookie: cookies.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    },
  });
  await expect(join(reloadedKey, request)).rejects.toMatchObject({ status: 502 });
  await expect(join("77777777-7777-4777-8777-777777777777", request)).rejects.toMatchObject({ status: 502 });
  expect(names).toEqual(["Ada", "Hasan"]);
});

it("asks the browser to wait as long as the engine asked while room for the call starts", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const env = testEnv();
  const tenantId = Schema.decodeUnknownSync(TenantIdSchema)(ids.tenantId);
  const identity: Identity = { provider: "google", userId: "owner", sessionId: "session", name: "Owner", email: "owner@example.test", avatarUrl: null, expiresAt: Date.now() + 60000 };
  const api = await Effect.runPromise(
    createChalkEffectClient({
      baseUrl: env.CHALK_API_ORIGIN,
      fetch: async (input, init) => {
        const path = new URL(new Request(input, init).url).pathname;
        if (path.endsWith("/entrance")) return Response.json({ prepared: true });
        if (path.endsWith("/live-episodes")) return Response.json({ spaces: [{ space_id: ids.spaceId, live_episode: null }] });
        return Response.json({ error: { code: "media.capacity_wait", message: "Room for this call is starting" } }, { status: 503, headers: { "Retry-After": "9" } });
      },
    }),
  );
  const engine = { api, tenantId, dashboardOrigin: env.DASHBOARD_ORIGIN, mcpUrl: "https://api.example.test/mcp", retryAfterSeconds: () => 9 };
  const join = ownerAccess(new Request(env.DASHBOARD_ORIGIN), env, engine, identity, { action: "join", spaceId: ids.spaceId, idempotencyKey: reloadedKey });
  await expect(join).rejects.toMatchObject({ status: 503, code: "capacity_wait", retryAfterSeconds: 9 });
});
