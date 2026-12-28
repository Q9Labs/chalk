import { whisperLanguageCodes, type TranscriptLanguage } from "@chalk/transcript-language";
import { z } from "zod";
import type { AccessGrant, Recording, Tenant } from "@q9labsai/chalk-client/effect";
import { SITE_ORIGIN } from "../site-origin";
import { ChalkCodePointLimits } from "@q9labsai/chalk-client/effect";
import { CONSENT_HANDLE_PATTERN } from "./return-path";
import type { VideoGroup, VideoState } from "./recording";
import type { AccountAction, AccountActionResults, AccountDTO } from "./account-contracts";
import type { FocusDTO } from "./focus-contracts";
export type { FocusDTO };
import type { TalkTimeDTO } from "./talk-time";

const id = z.uuid();
export const spaceNameMaxCodePoints = ChalkCodePointLimits["CreateSpaceRequest.name"];
const name = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Array.from(value).length <= spaceNameMaxCodePoints, "Call name is too long");
const idempotencyKey = z.uuid();
const transcriptLanguage = z.enum(["auto", ...whisperLanguageCodes]);
const admission = z.enum(["anyone", "knock"]);
export const knockDecisionState = z.enum(["none", "in_flight", "retryable"]);
export const knockDecisionAction = z.enum(["approve", "deny"]).nullable();
export const pageQuery = z.strictObject({ cursor: z.string().max(1024).optional() });
export const callQuery = z.strictObject({ spaceId: id, cursor: z.string().max(1024).optional() });
export const callStatusQuery = z.strictObject({ spaceId: id });
export const callMetadataQuery = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("recording"), spaceId: id, id, view: z.enum(["call", "past-session"]).optional() }), z.strictObject({ kind: z.literal("transcript"), spaceId: id, id })]);
export type CallMetadataQuery = z.infer<typeof callMetadataQuery>;
/** The name of a call made without one, and the slug it gets. */
export const DEFAULT_CALL_NAME = "New call";
/** The most rows Home lists. One status check covers them all with one engine read, and 300 ids fit in a GET URL. */
export const HOME_STATUS_ROWS = 300;
const spaceIds = (most: number) =>
  z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(id).min(1).max(most));
/** Home's check reads activity for up to 300 calls; the call page's roster check uses the engine's 30-Space live read. */
export const homeStatusQuery = z.union([z.strictObject({ home: z.literal("1"), spaceIds: spaceIds(HOME_STATUS_ROWS).default([]) }), z.strictObject({ home: z.undefined().optional(), spaceIds: spaceIds(30) })]);
export type HandoverAction = z.infer<typeof handoverAction>;
export type HomeStatusQuery = z.infer<typeof homeStatusQuery>;
export const pastQuery = z.strictObject({ spaceId: id, episodeId: id, cursor: z.string().max(1024).optional() });
const instant = z.iso.datetime({ offset: true });
const listFilters = { cursor: z.string().max(1024).optional(), q: z.string().trim().max(200).optional(), from: instant.optional(), to: instant.optional(), spaceId: id.optional() };
/** Past sessions across every call. `show` narrows to what a session kept. */
const sessionShows = ["all", "recording", "transcript", "none"] as const;
const recordingStatuses = ["ready", "processing", "prepare", "failed", "expired"] as const;
export const sessionsQuery = z.strictObject({ ...listFilters, show: z.enum(sessionShows).optional() });
/** Recorded sessions across every call. `status` is the state of the video. */
export const recordingsQuery = z.strictObject({ ...listFilters, status: z.enum(recordingStatuses).optional() });
export type SessionsQuery = z.infer<typeof sessionsQuery>;
export type RecordingsQuery = z.infer<typeof recordingsQuery>;
export const developerQuery = z.strictObject({ keyCursor: z.string().max(1024).optional(), webhookCursor: z.string().max(1024).optional() });
const consentHandle = z.string().regex(new RegExp(`^${CONSENT_HANDLE_PATTERN}$`));
export const handoverQuery = z.strictObject({ handoverId: id });
export const handoverAction = z.strictObject({ action: z.literal("accept-handover"), handoverId: id });
export type HandoverDTO = { id: string; tenantId: string; status: "pending" | "accepted" | "canceled" | "expired"; expiresAt: string; acceptedAt: string | null; recipientMatches: boolean };
export const connectQuery = z.strictObject({ request: consentHandle });
export const connectAction = z.discriminatedUnion("action", [z.strictObject({ action: z.literal("approve-connection"), request: consentHandle, scope: z.enum(["chalk:read", "chalk:manage"]) }), z.strictObject({ action: z.literal("deny-connection"), request: consentHandle })]);
export const connectionsAction = z.strictObject({ action: z.literal("revoke-connection"), connectionId: id });
const renameCall = z.strictObject({ action: z.literal("rename-call"), spaceId: id, name });
const setTranscriptLanguage = z.strictObject({ action: z.literal("set-transcript-language"), spaceId: id, transcriptLanguage: transcriptLanguage.nullable() });
const setAdmission = z.strictObject({ action: z.literal("set-admission"), spaceId: id, admission });
export const homeAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create-call"), name: name.optional(), admission, transcriptLanguage: transcriptLanguage.optional(), idempotencyKey }),
  renameCall,
  setTranscriptLanguage,
  setAdmission,
  z.strictObject({ action: z.literal("archive-call"), spaceId: id }),
  z.strictObject({ action: z.literal("restore-call"), spaceId: id }),
]);
export const callAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("join"), spaceId: id, idempotencyKey }),
  z.strictObject({ action: z.literal("refresh-access"), spaceId: id, joinKey: idempotencyKey.optional(), ownerSeat: z.string().min(1).max(2048).optional(), currentMediaToken: z.string().min(1).max(8192).optional() }),
  renameCall,
  setTranscriptLanguage,
  setAdmission,
  z.strictObject({ action: z.literal("rotate-link"), spaceId: id, idempotencyKey }),
  z.strictObject({ action: z.literal("end-for-everyone"), spaceId: id, episodeId: id, idempotencyKey }),
  z.strictObject({ action: z.literal("approve-knock"), spaceId: id, requestHandle: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/), idempotencyKey }),
  z.strictObject({ action: z.literal("deny-knock"), spaceId: id, requestHandle: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/), idempotencyKey }),
]);
export const transcriptTextQuery = z.strictObject({ spaceId: id, episodeId: id, transcriptId: id });
export type TranscriptTextQuery = z.infer<typeof transcriptTextQuery>;
export const pastAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create-transcript"), spaceId: id, episodeId: id, recordingId: id, idempotencyKey }),
  z.strictObject({ action: z.literal("recording-url"), spaceId: id, episodeId: id, recordingId: id, download: z.boolean() }),
  z.strictObject({ action: z.literal("export-recording"), spaceId: id, episodeId: id, recordingId: id, idempotencyKey }),
  z.strictObject({ action: z.literal("transcripts"), spaceId: id, episodeId: id, recordingId: id, view: z.enum(["call", "past-session"]).optional() }),
  z.strictObject({ action: z.literal("transcript-document"), spaceId: id, episodeId: id, transcriptId: id }),
  z.strictObject({ action: z.literal("delete-transcript"), spaceId: id, episodeId: id, transcriptId: id }),
]);
const scope = z.enum(["spaces:read", "spaces:write", "episodes:read", "episodes:write", "focus:read", "recordings:read", "recordings:write", "transcriptions:read", "transcriptions:write", "webhooks:read", "webhooks:write"]);
const eventType = z.enum([
  "episode.ended",
  "episode.started",
  "participant.joined",
  "participant.left",
  "participant.focus_changed",
  "focus.completed",
  "recording.started",
  "recording.completed",
  "recording.failed",
  "recording.deleted",
  "transcript.started",
  "transcript.completed",
  "transcript.failed",
  "space.archived",
  "space.created",
  "space.restored",
  "space.updated",
]);
const webhookFields = { name, url: z.url().refine((value) => new URL(value).protocol === "https:", "HTTPS required"), enabled: z.boolean(), eventTypes: z.array(eventType).min(1).max(17) };
const websiteOrigin = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return !value.includes("\\") && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash && ((url.protocol === "https:" && /^https:\/\/[^/?#\s]+$/.test(value)) || (url.protocol === "http:" && url.hostname === "localhost" && /^http:\/\/localhost:[0-9]+$/.test(value)));
    } catch {
      return false;
    }
  }, "Use an HTTPS origin or http://localhost with an explicit port")
  .transform((value) => {
    const url = new URL(value);
    return url.protocol === "http:" ? `http://localhost:${url.port || "80"}` : url.origin;
  });
const allowedWebsites = z
  .array(websiteOrigin)
  .max(32)
  .transform((origins) => [...new Set([SITE_ORIGIN, ...origins])])
  .refine((origins) => origins.length <= 32, "At most 32 origins including chalkmeet.com");
export const developerAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("set-default-transcript-language"), transcriptLanguage }),
  z.strictObject({ action: z.literal("set-recording-render-mode"), mode: z.enum(["on_demand", "automatic"]) }),
  z.strictObject({ action: z.literal("set-recording-chat"), chat: z.enum(["shown", "hidden"]) }),
  z.strictObject({ action: z.literal("allowed-websites") }),
  z.strictObject({ action: z.literal("set-allowed-websites"), origins: allowedWebsites }),
  z.strictObject({ action: z.literal("create-key"), name, scopes: z.array(scope).min(1).max(10), expiresAt: z.iso.datetime(), idempotencyKey }),
  z.strictObject({ action: z.literal("rotate-key"), keyId: id, expiresAt: z.iso.datetime(), idempotencyKey }),
  z.strictObject({ action: z.literal("revoke-key"), keyId: id }),
  z.strictObject({ action: z.literal("create-webhook"), ...webhookFields, idempotencyKey }),
  z.strictObject({ action: z.literal("update-webhook"), webhookId: id, name: webhookFields.name.optional(), url: webhookFields.url.optional(), enabled: webhookFields.enabled.optional(), eventTypes: webhookFields.eventTypes.optional(), revision: z.number().int().positive(), idempotencyKey }),
  z.strictObject({ action: z.literal("delete-webhook"), webhookId: id, revision: z.number().int().positive(), idempotencyKey }),
  z.strictObject({ action: z.literal("rotate-webhook-secret"), webhookId: id, revokePreviousImmediately: z.boolean(), idempotencyKey }),
  z.strictObject({ action: z.literal("test-webhook"), webhookId: id, idempotencyKey }),
  z.strictObject({ action: z.literal("webhook-deliveries"), webhookId: id, cursor: z.string().max(1024).optional() }),
  z.strictObject({ action: z.literal("webhook-delivery"), webhookId: id, deliveryId: id }),
  z.strictObject({ action: z.literal("redeliver-webhook"), webhookId: id, deliveryId: id, idempotencyKey }),
]);
export type HomeAction = z.infer<typeof homeAction>;
export type CallAction = z.infer<typeof callAction>;
export type PastSessionAction = z.infer<typeof pastAction>;
export type DeveloperAction = z.infer<typeof developerAction>;
export type ConnectAction = z.infer<typeof connectAction>;
export type ConnectionsAction = z.infer<typeof connectionsAction>;
export type ConnectDTO = { clientName: string; redirectHost: string; requestedScope: "chalk:read" | "chalk:manage"; tenantName: string | null };
export type ConnectionDTO = { id: string; clientName: string; scope: "chalk:read" | "chalk:manage"; lastUsedAt: string | null; createdAt: string };
export type ConnectionsDTO = {
  /** The address an AI app adds as a remote MCP server. */ mcpUrl: string;
  connections: ConnectionDTO[];
  nextCursor: string | null;
  /** The name of every connected app, on the first page only. */ connectedNames: string[];
  /** The grants could not be read. The address above is still good. */ listError: boolean;
};
/** `callName` is the name this person joins calls under: the one they chose in Settings, else `name`. */
export type ProfileDTO = { id: string; name: string; callName: string; email: string; avatarUrl: string | null };
export type SessionDTO = { profile: ProfileDTO; csrfToken: string };
export type CallDTO = { transcriptLanguage?: TranscriptLanguage | null; id: string; name: string; archived: boolean; admission: "anyone" | "knock"; createdAt: string; slug: string };
export type LiveDTO = { spaceId: string; episode: null | { id: string; count: number; participants: { id: string; name: string }[] } };
export type EpisodeDTO = { id: string; status: "active" | "ending" | "ended"; startedAt: string; endedAt: string | null };
export type RecordingDTO = {
  id: string;
  status: Recording["status"];
  sourceStatus: Recording["source"]["status"];
  sourceExpiresAt: string | null;
  exportStatus: Recording["export"]["status"];
  exportRetryable: boolean;
  failureCode: string | null;
  failureMessage: string | null;
  transcriptionStatus: Recording["transcription_preparation"]["status"];
  transcriptionExpiresAt: string | null;
  createdAt: string;
  transcripts?: TranscriptDTO[];
};
export type TranscriptDTO = { id: string; status: string; languages: readonly string[]; createdAt: string };
export type KeyDTO = { id: string; name: string; prefix: string; scopes: readonly string[]; expiresAt: string; revokedAt: string | null; lastUsedAt: string | null };
export type WebhookDTO = { id: string; name: string; url: string; enabled: boolean; revision: number; eventTypes: readonly string[]; lastDelivery?: DeliveryDTO | null };
export type AttendanceDTO = { kind: "available"; participants: { id: string; name: string; kind: "user" | "agent" | "guest"; externalId: string | null; isYou: boolean; firstJoinedAt: string; lastLeftAt: string | null }[] };
export type HomeCallDTO = CallDTO & { inviteUrl: string | null; lastActiveAt: string | null; recentPeople: { id: string; name: string }[] };
export type CueDTO = { startMs: number; endMs: number; text: string; speaker: { name: string | null; participantRef: string } | null };
export type DeliveryDTO = { id: string; state: string; createdAt: string; eventType: string; attempts: number; status: number | null };
export type HomeDTO = { calls: HomeCallDTO[]; live: LiveDTO[]; nextCursor: string | null };
export type CallPageDTO = {
  call: CallDTO;
  inviteUrl: string;
  episodes: (EpisodeDTO & { participantCount: number; recordings: RecordingDTO[]; recordingsNextCursor: string | null })[];
  live: LiveDTO["episode"];
  nextCursor: string | null;
  knocks: { handle: string; name: string; requestedAt: string; expiresAt: string; state: string; decisionState: z.infer<typeof knockDecisionState>; decisionAction: z.infer<typeof knockDecisionAction> }[];
};
export type PastSessionDTO = { callName: string; episode: EpisodeDTO; attendance: AttendanceDTO; focus: FocusDTO | null; talkTime: TalkTimeDTO; recordings: RecordingDTO[]; nextCursor: string | null };
/** One past session of one call, with what it kept. `recording` is the session's newest completed recording, else its newest. */
export type SessionRowDTO = {
  spaceId: string;
  callName: string;
  episode: EpisodeDTO;
  participantCount: number;
  recording: { id: string; video: VideoState; failureMessage: string | null } | null;
  transcript: "none" | "ready" | "processing";
  /** The recording's transcripts that still exist, which is what deleting its transcript removes. */
  transcriptIds: string[];
};
/** Counts over every session the filters match, not only the page. */
/** Sessions per page. Each row costs one attendance read. */
export const PAGE_ROWS = 10;
export type SessionTotalsDTO = { sessions: number; seconds: number; recorded: number; transcripts: number; video: Record<VideoGroup, number> };
export type SessionListDTO = {
  rows: SessionRowDTO[];
  totals: SessionTotalsDTO;
  /** The calls with sessions in the range, most recent first, for the Call filter. */
  calls: { id: string; name: string }[];
  nextCursor: string | null;
  /** More calls or sessions matched than one answer reads, so the oldest are left out. */
  truncated: boolean;
};
export type AllowedWebsitesDTO = { allowedWebsites: readonly string[] };
export type TranscriptLanguageSettingsDTO = { transcriptLanguage: TranscriptLanguage };
export type RecordingRenderSettingsDTO = { recordingRenderMode: Tenant["recording_render_mode"] };
export type RecordingChatSettingsDTO = { recordingChat: Tenant["recording_chat"] };
export type DeveloperDTO = AllowedWebsitesDTO & RecordingRenderSettingsDTO & RecordingChatSettingsDTO & Partial<TranscriptLanguageSettingsDTO> & { tenantId: Tenant["id"]; keys: KeyDTO[]; webhooks: WebhookDTO[]; nextKeyCursor: string | null; nextWebhookCursor: string | null };
export type SecretDTO = { id: string; secret: string };
export type ArtifactURLDTO = { url: string; expiresAt: string; method: string; headers: Readonly<Record<string, readonly string[]>> };
export type DashboardErrorDTO = { error: { code: string; retryable?: true; retryAfterSeconds?: number } };

export type OwnerAccessDTO = { access: AccessGrant; ownerSeat?: string; deadlineCeiling?: string };

export type CallStatusDTO = { latestEpisodeId: string | null; episode: Pick<EpisodeDTO, "id" | "status"> | null; knocks: CallPageDTO["knocks"] };
/** `first` is the first page, sent when a call Home doesn't list is among the five most recently used. */
export type HomeStatusDTO = { live: LiveDTO[]; calls: Pick<HomeCallDTO, "id" | "archived" | "lastActiveAt" | "recentPeople">[]; first?: HomeDTO };

export type CallMetadataDTO = { kind: "recording"; recording: RecordingDTO } | { kind: "transcript"; transcript: TranscriptDTO };

/** Each dashboard page: what a read takes and returns, and the actions a POST accepts. The server's route table and the browser client are both typed from this. */
export type DashboardPages = {
  account: { query: Record<string, never>; data: AccountDTO; action: AccountAction };
  "call-metadata": { query: CallMetadataQuery; data: CallMetadataDTO; action: never };
  "call-status": { query: { spaceId: string }; data: CallStatusDTO; action: never };
  "call-invite": { query: { spaceId: string }; data: Pick<CallPageDTO, "inviteUrl">; action: never };
  "home-status": { query: { spaceIds?: string; home?: "1" }; data: HomeStatusDTO; action: never };
  home: { query: { cursor?: string }; data: HomeDTO; action: HomeAction };
  call: { query: { spaceId: string; cursor?: string }; data: CallPageDTO; action: CallAction };
  "past-session": { query: { spaceId: string; episodeId: string; cursor?: string }; data: PastSessionDTO; action: PastSessionAction };
  sessions: { query: SessionsQuery; data: SessionListDTO; action: never };
  recordings: { query: RecordingsQuery; data: SessionListDTO; action: never };
  developer: { query: { keyCursor?: string; webhookCursor?: string }; data: DeveloperDTO; action: DeveloperAction };
  handover: { query: { handoverId: string }; data: HandoverDTO; action: HandoverAction };
  connect: { query: { request: string }; data: ConnectDTO; action: ConnectAction };
  connections: { query: { cursor?: string }; data: ConnectionsDTO; action: ConnectionsAction };
};
export type DashboardPage = keyof DashboardPages;

type Ok = { ok: true };
export type DeliveryDetailDTO = { id: string; state: string; eventType: string; attemptCount: number; attempts: { status: number | null; errorCode: string | null; finishedAt: string | null }[] };

/** What each action returns. */
export type ActionResults = AccountActionResults & {
  "create-call": { call: CallDTO };
  "rename-call": { call: CallDTO };
  "set-admission": { call: CallDTO };
  "set-transcript-language": { call: CallDTO };
  "set-default-transcript-language": TranscriptLanguageSettingsDTO;
  "archive-call": { call: CallDTO };
  "restore-call": { call: CallDTO };
  join: OwnerAccessDTO;
  "refresh-access": OwnerAccessDTO;
  "rotate-link": { inviteUrl: string };
  "end-for-everyone": Ok;
  "approve-knock": Ok;
  "deny-knock": Ok;
  "create-transcript": { transcript: TranscriptDTO };
  "recording-url": ArtifactURLDTO;
  "export-recording": { recording: RecordingDTO };
  transcripts: { transcripts: TranscriptDTO[] };
  "transcript-document": { cues: CueDTO[] };
  "delete-transcript": Ok;
  "allowed-websites": AllowedWebsitesDTO;
  "set-allowed-websites": AllowedWebsitesDTO;
  "set-recording-render-mode": RecordingRenderSettingsDTO;
  "set-recording-chat": RecordingChatSettingsDTO;
  "create-key": SecretDTO;
  "rotate-key": SecretDTO;
  "revoke-key": Ok;
  "create-webhook": { webhook: WebhookDTO; secret: string };
  "update-webhook": { webhook: WebhookDTO };
  "delete-webhook": Ok;
  "rotate-webhook-secret": SecretDTO;
  "test-webhook": { deliveryId: string };
  "webhook-deliveries": { deliveries: DeliveryDTO[]; nextCursor: string | null };
  "webhook-delivery": DeliveryDetailDTO;
  "redeliver-webhook": { deliveryId: string };
  "accept-handover": { handover: HandoverDTO };
  "approve-connection": { redirectUrl: string };
  "deny-connection": { redirectUrl: string };
  "revoke-connection": Ok;
};

/** What the action `A` returns, as a union over the actions it may be. */
export type ActionResult<A extends { action: string }> = A extends { action: infer K } ? (K extends keyof ActionResults ? ActionResults[K] : never) : never;
