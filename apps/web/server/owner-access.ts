import { Effect, Schema } from "effect";
import { EpisodeIdSchema, ParticipantIdSchema, SpaceIdSchema, type Episode, type EpisodeId, type SpaceId } from "@q9labsai/chalk-client/effect";
import type { Engine } from "./engine";
import { live, run } from "./engine";
import { episodeDeadlineCeiling } from "./call";
import type { DashboardEnvironment } from "./config";
import type { Identity } from "./identity";
import { seal } from "./cookies";
import { callName } from "./account";
import { admittedName, readOwnerSeat, writeOwnerSeat, type OwnerSeat } from "./owner-seats";
import { DashboardError, json } from "./http";
import type { CallAction, OwnerAccessDTO } from "../src/lib/dashboard/contracts";

// Domain-separated, Tenant/owner/Episode-bound retry identity. A deliberate new
// join uses a new idempotency key and therefore gets a new seat.
async function ownerParticipantId(tenantId: Engine["tenantId"], userId: string, spaceId: SpaceId, episodeId: EpisodeId, idempotencyKey: string, version: 4 | 5) {
  // A SHA-1 name hash in the URL namespace, stamped as version 4. Participant
  // webhooks carry this id, and the version 1 webhook contract that Sync and the
  // SDK enforce accepts only version 4, so a version 5 id fails the join.
  // Version 5 only reproduces seats admitted before this change.
  const namespace = Uint8Array.from([0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8]);
  const name = new TextEncoder().encode(JSON.stringify(["dashboard-owner-seat-v1", tenantId, userId, spaceId, episodeId, idempotencyKey]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array([...namespace, ...name])));
  const bytes = new DataView(digest.buffer);
  bytes.setUint8(6, (bytes.getUint8(6) & 0x0f) | (version << 4));
  bytes.setUint8(8, (bytes.getUint8(8) & 0x3f) | 0x80);
  const hex = Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return Schema.decodeUnknownSync(ParticipantIdSchema)(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
}
type Join = Extract<CallAction, { action: "join" | "refresh-access" }>;

/** A new grant for a seat this browser already holds. If another connection took the media slot, replace it. */
async function refreshAccess(request: Request, env: DashboardEnvironment, engine: Engine, person: Identity, action: Extract<Join, { action: "refresh-access" }>): Promise<Response> {
  const spaceId = Schema.decodeUnknownSync(SpaceIdSchema)(action.spaceId);
  const seat = await readOwnerSeat(request, env, person, action);
  const episodeId = Schema.decodeUnknownSync(EpisodeIdSchema)(seat.episodeId);
  const grantParams = { tenant_id: engine.tenantId, space_id: spaceId, episode_id: episodeId, participant_id: Schema.decodeUnknownSync(ParticipantIdSchema)(seat.participantId) };
  const access = await run(
    engine.api.default
      .issueAccessGrant({
        params: grantParams,
        payload: { participant_generation: seat.generation, replace_media_connection: action.currentMediaToken === undefined, current_media_token: action.currentMediaToken },
      })
      .pipe(
        Effect.catchTag("ParticipantConnectionSupersededError", () =>
          engine.api.default.issueAccessGrant({
            params: grantParams,
            payload: { participant_generation: seat.generation, replace_media_connection: true },
          }),
        ),
      ),
  );
  const episode = await run(engine.api.episodes.getEpisode({ params: { tenant_id: engine.tenantId, space_id: spaceId, episode_id: episodeId } }));
  return ownerResponse(request, env, person, seat, access, episode);
}

/** The Episode that is live in the Space, or a new one. Two owners starting at once both end up in the same Episode. */
async function liveOrNewEpisode(engine: Engine, spaceId: SpaceId, idempotencyKey: string): Promise<EpisodeId> {
  const current = (await live(engine, [spaceId]))[0]?.episode;
  if (current) return Schema.decodeUnknownSync(EpisodeIdSchema)(current.id);
  try {
    return (await run(engine.api.episodes.createEpisode({ params: { tenant_id: engine.tenantId, space_id: spaceId }, headers: { "Idempotency-Key": idempotencyKey }, payload: {} }))).id;
  } catch (error) {
    // Room for the call is starting: the browser waits as long as the engine asked, then joins again.
    if (error instanceof DashboardError && error.code === "capacity_wait") throw new DashboardError(503, "capacity_wait", engine.retryAfterSeconds?.() ?? 15);
    if (!(error instanceof DashboardError) || error.status !== 409) throw error;
    const raced = (await live(engine, [spaceId]))[0]?.episode?.id;
    if (!raced) throw error;
    return Schema.decodeUnknownSync(EpisodeIdSchema)(raced);
  }
}

export async function ownerAccess(request: Request, env: DashboardEnvironment, engine: Engine, person: Identity, action: Join): Promise<Response> {
  if (action.action === "refresh-access") return refreshAccess(request, env, engine, person, action);
  const spaceId = Schema.decodeUnknownSync(SpaceIdSchema)(action.spaceId);
  const params = { tenant_id: engine.tenantId, space_id: spaceId };
  await run(engine.api.spaces.prepareSpaceEntrance({ params }));
  const episodeId = await liveOrNewEpisode(engine, spaceId, action.idempotencyKey);
  const seat = (version: 4 | 5) => ownerParticipantId(engine.tenantId, person.userId, spaceId, episodeId, action.idempotencyKey, version);
  const [seatId, previousSeatId, admitted] = await Promise.all([seat(4), seat(5), admittedName(request, env, person, spaceId, action.idempotencyKey)]);
  const name = admitted ?? (await callName(request, env, person));
  const admit = (participantId: typeof seatId) =>
    engine.api.episodes.admitEpisodeParticipant({
      params: { ...params, episode_id: episodeId },
      headers: { "Idempotency-Key": action.idempotencyKey },
      payload: { admission: "direct", participant_id: participantId, role: "owner", name },
    });
  const { admission: result, previous } = await run(
    admit(seatId).pipe(
      Effect.map((admission) => ({ admission, previous: false })),
      // A tab reloading a call it joined before version 4 seat ids replays its
      // join key, and the API refuses a different id under that key. Resume
      // the seat the key already admitted. Remove once every Episode started
      // before this change has ended.
      Effect.catchTag("RequestIdempotencyConflictError", () => admit(previousSeatId).pipe(Effect.map((admission) => ({ admission, previous: true })))),
    ),
  );
  // Sync never committed that seat's join, and with a participant webhook it
  // never can. The browser drops the key on this code and joins again with a
  // fresh one, which gets a version 4 seat; the old seat's lease expires.
  if (previous && result.participant.status === "joining") throw new DashboardError(409, "participant_not_active");
  if (!result.access) throw new DashboardError(409, "admission_pending");
  const episode = await run(engine.api.episodes.getEpisode({ params: { ...params, episode_id: episodeId } }));
  return ownerResponse(request, env, person, { userId: person.userId, sessionId: person.sessionId, spaceId, episodeId, participantId: result.participant.id, generation: result.participant.generation, joinKey: action.idempotencyKey, name }, result.access, episode);
}
async function ownerResponse(request: Request, env: DashboardEnvironment, person: Identity, binding: Omit<OwnerSeat, "expiresAt">, access: OwnerAccessDTO["access"], episode: Episode): Promise<Response> {
  // Not bounded by the Episode's deadline: the host can extend it before the next renewal, and the engine refuses an ended Episode itself.
  const seat = { ...binding, expiresAt: Math.min(person.expiresAt, Date.parse(access.media.expires_at), Date.parse(access.sync.expires_at)) };
  const response = json({ access, ownerSeat: await seal(seat, env.SESSION_SECRET, "owner-seat"), deadlineCeiling: episodeDeadlineCeiling(episode) } satisfies OwnerAccessDTO);
  await writeOwnerSeat(request, response, env, person, seat);
  return response;
}
