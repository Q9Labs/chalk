import type { AccessRefreshRequest } from "./access-refresh.js";
import type { AccessGrant } from "../access/grant.js";
export type { AccessGrant } from "../access/grant.js";
import type { TenantHandoverClient } from "./tenant-handover-types.js";
import type { APIKeyList, APIKeyWithSecret, CreateAPIKeyInput, ListAPIKeysInput, RotateAPIKeyInput } from "./api-key-types.js";
import type { PageInput, ServerResourceMethods, ServerSchemas } from "./resource-types.js";
export type * from "./api-key-types.js";
export type ChalkServerHeaders = Readonly<Record<string, string>>;
export type ChalkServerClientOptions = {
  readonly apiKey: string;
  readonly tenantId: string;
  readonly apiBaseURL: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: ChalkServerHeaders;
};
export type ChalkIdempotencyOptions = { readonly idempotencyKey?: string };
export type RecordingPolicy = "disabled" | "manual" | "automatic";
export type TranscriptionPolicy = "disabled" | "on_demand" | "automatic";
export type CreateSpaceInput = {
  readonly admissionPolicy?: unknown;
  readonly defaultEpisodeDurationSeconds: number;
  readonly lingerWindowSeconds: number;
  readonly maximumEpisodeDurationSeconds: number;
  readonly mediaPlane?: "chalk_sfu";
  readonly metadata?: unknown;
  readonly name: string;
  readonly recordingPolicy?: RecordingPolicy;
  readonly recurringPolicy?: unknown;
  readonly slug: string;
  readonly transcriptionPolicy?: TranscriptionPolicy;
};
export type UpdateSpaceInput = {
  readonly metadata?: ServerSchemas["UpdateSpaceRequest"]["metadata"];
  readonly recordingPolicy?: RecordingPolicy;
  readonly transcriptionPolicy?: TranscriptionPolicy;
};
export type Space = {
  readonly admission_policy: unknown;
  readonly archived: boolean;
  readonly archived_at?: string;
  readonly created_at: string;
  readonly created_by_user_id: string | null;
  readonly default_episode_duration_seconds: number;
  readonly id: string;
  readonly linger_window_seconds: number;
  readonly maximum_episode_duration_seconds: number;
  readonly media_plane: string;
  /** The Space's own plane; null means it inherits the Tenant or deployment default. */
  readonly media_plane_setting: string | null;
  /** The plane a new Episode would start on, before client capability and node room. Read-only. */
  readonly effective_media_plane: string | null;
  readonly metadata: unknown;
  readonly name: string;
  readonly recording_policy: RecordingPolicy;
  readonly recurring_policy: unknown;
  readonly roles: readonly {
    readonly capabilities: readonly string[];
    readonly id: string;
    readonly name: string;
  }[];
  readonly slug: string;
  readonly tenant_id: string;
  readonly transcription_policy: TranscriptionPolicy;
  readonly updated_at: string;
};
export type Pagination = {
  readonly has_more: boolean;
  readonly next_cursor: string | null;
  readonly page_size: number;
};
export type SpaceList = {
  readonly spaces: readonly Space[];
  readonly pagination: Pagination;
};
export type ListSpacesInput = PageInput & {
  readonly archived?: boolean;
};
export type CreateEpisodeInput = {
  readonly metadata?: unknown;
  readonly startedAt?: string | null;
};
export type Episode = ServerSchemas["Episode"];
export type EpisodeAttendance = ServerSchemas["EpisodeAttendance"];
export type EpisodeDeadline = ServerSchemas["EpisodeDeadline"];
export type EpisodeFocus = ServerSchemas["EpisodeFocus"];
export type EpisodeList = ServerSchemas["EpisodeList"];
export type EpisodeTalkTime = ServerSchemas["EpisodeTalkTime"];
export type SpaceLiveEpisodeList = ServerSchemas["SpaceLiveEpisodeList"];
export type ListEpisodesInput = PageInput;
export type ListLiveEpisodesInput = {
  readonly spaceIds: readonly ServerSchemas["SpaceId"][];
};
export type SetEpisodeDeadlineInput = {
  readonly deadlineAt: ServerSchemas["SetEpisodeDeadlineRequest"]["deadline_at"];
};
type ExternalOperation = {
  readonly created_at: string;
  readonly deadline_generation?: number | null;
  readonly id: string;
  readonly operation_name: string;
  readonly request_key: string;
  readonly status: string;
  readonly target_participant_generation?: number | null;
  readonly target_participant_id?: string | null;
};
export type EpisodeEnd = ServerSchemas["EpisodeEnd"];
export type AdmitParticipantInput = {
  readonly admission?: ServerSchemas["AdmitEpisodeParticipantRequest"]["admission"];
  /** Stable person key scoped to this tenant. Mutually exclusive with identityId. */
  readonly identityExternalId?: string;
  readonly identityId?: string;
  readonly metadata?: unknown;
  readonly name: string;
  readonly participantId?: string;
  readonly role: string;
};
type Participant = {
  readonly capabilities: readonly string[];
  readonly episode_id: string;
  readonly generation: number;
  readonly id: string;
  readonly identity_id?: string | null;
  readonly role: string;
  readonly space_id: string;
  readonly status: string;
  readonly tenant_id: string;
};
export type ParticipantLifecycle = {
  readonly access?: AccessGrant | null;
  readonly admission_request?: {
    readonly expires_at: string;
    readonly id: string;
    readonly status: string;
  } | null;
  readonly expires_at?: string;
  readonly lifecycle_intent: {
    readonly created_at: string;
    readonly id: string;
    readonly intent_name: string;
    readonly participant_generation?: number | null;
    readonly participant_id?: string | null;
    readonly request_key: string;
    readonly status: string;
  };
  readonly media_plane?: {
    readonly client_payload: Readonly<Record<string, unknown>>;
    readonly provider: string;
  } | null;
  readonly participant: Participant;
  readonly sync_token?: string;
};
export type RemoveParticipantInput = {
  readonly participantGeneration: number;
};
export type ParticipantRemoval = {
  readonly external_operation: ExternalOperation;
  readonly participant: Participant;
};
export type IssueAccessGrantInput =
  | {
      readonly participantGeneration: number;
      readonly currentMediaToken: string;
      readonly replaceMediaConnection?: false;
    }
  | {
      readonly participantGeneration: number;
      readonly currentMediaToken?: string;
      readonly replaceMediaConnection: true;
      readonly expectedMediaConnectionId?: string;
    };
export type SpacePublicInvite = {
  readonly admission_mode: string;
  readonly canonical_url: string;
  readonly created_at: string;
  readonly disabled_at?: string | null;
  readonly enabled: boolean;
  readonly generation: number;
  readonly public_role: string;
  readonly rotated_at?: string | null;
  readonly schema_version: string;
  readonly space_id: string;
  readonly tenant_id: string;
  readonly updated_at: string;
};
export type PublicAdmissionRequest = {
  readonly display_name: string;
  readonly expires_at: string;
  readonly request_handle: string;
  readonly requested_at: string;
  readonly state: string;
};
export type PublicAdmissionRequestPage = {
  readonly requests: readonly PublicAdmissionRequest[];
};
export type UpdateSpacePublicInviteInput = {
  readonly enabled: boolean;
};
export type ListPublicAdmissionRequestsInput = {
  readonly state?: "pending";
};
export type RecordingSourceStatus = "pending" | "available" | "failed" | "expired";
export type RecordingSource = {
  readonly expires_at?: string | null;
  readonly status: RecordingSourceStatus;
};
export type RecordingExportStatus = "none" | "pending" | "ready" | "failed" | "unavailable";
export type RecordingExport = {
  readonly failure_code?: string | null;
  readonly failure_message?: string | null;
  readonly job_id?: string | null;
  readonly retryable: boolean;
  readonly source_expires_at?: string | null;
  readonly status: RecordingExportStatus;
};
export type Recording = {
  readonly created_at: string;
  readonly episode_id: string;
  readonly export: RecordingExport;
  readonly failure_code: string | null;
  readonly id: string;
  readonly metadata: unknown;
  readonly source: RecordingSource;
  readonly space_id: string;
  readonly status: "pending" | "processing" | "completed" | "failed";
  readonly storage_key: string | null;
  readonly storage_provider: "r2";
  readonly tenant_id: string;
  readonly updated_at: string;
};
export type RecordingDownloadURL = {
  readonly expires_at: string;
  readonly method: string;
  readonly signed_at: string;
  readonly signed_headers: Readonly<Record<string, readonly string[]>>;
  readonly url: string;
};
export type RecordingExportRequestAcceptedResponse = {
  readonly export: RecordingExport;
  readonly recording: Recording;
};
export type RecordingList = {
  readonly pagination: Pagination;
  readonly recordings: readonly Recording[];
};
export type ListRecordingsInput = PageInput & {
  readonly episodeId?: string;
  readonly spaceId?: string;
};
export type CreateRecordingDownloadURLInput = {
  readonly expiresInSeconds: number;
  readonly download?: boolean;
};
export type ChalkServerClient = ServerResourceMethods & {
  readonly spaces: {
    archive(spaceId: string): Promise<Space>;
    create(input: CreateSpaceInput, options?: ChalkIdempotencyOptions): Promise<Space>;
    get(spaceId: string): Promise<Space>;
    list(input?: ListSpacesInput): Promise<SpaceList>;
    restore(spaceId: string): Promise<Space>;
    update(spaceId: string, input: UpdateSpaceInput): Promise<Space>;
  };
  readonly episodes: {
    attendance(spaceId: string, episodeId: string): Promise<EpisodeAttendance>;
    create(spaceId: string, input: CreateEpisodeInput, options?: ChalkIdempotencyOptions): Promise<Episode>;
    end(spaceId: string, episodeId: string, options?: ChalkIdempotencyOptions): Promise<EpisodeEnd>;
    focus(spaceId: string, episodeId: string): Promise<EpisodeFocus>;
    get(spaceId: string, episodeId: string): Promise<Episode>;
    list(spaceId: string, input?: ListEpisodesInput): Promise<EpisodeList>;
    listLive(input: ListLiveEpisodesInput): Promise<SpaceLiveEpisodeList>;
    setDeadline(spaceId: string, episodeId: string, input: SetEpisodeDeadlineInput, options?: ChalkIdempotencyOptions): Promise<EpisodeDeadline>;
    talkTime(spaceId: string, episodeId: string): Promise<EpisodeTalkTime>;
  };
  readonly participants: {
    admit(spaceId: string, episodeId: string, input: AdmitParticipantInput, options?: ChalkIdempotencyOptions): Promise<ParticipantLifecycle>;
    issueAccess(spaceId: string, episodeId: string, participantId: string, input: IssueAccessGrantInput, refreshRequest?: AccessRefreshRequest): Promise<AccessGrant>;
    remove(spaceId: string, episodeId: string, participantId: string, input: RemoveParticipantInput, options?: ChalkIdempotencyOptions): Promise<ParticipantRemoval>;
  };
  readonly apiKeys: {
    create(input: CreateAPIKeyInput): Promise<APIKeyWithSecret>;
    list(input?: ListAPIKeysInput): Promise<APIKeyList>;
    rotate(apiKeyId: string, input?: RotateAPIKeyInput): Promise<APIKeyWithSecret>;
    revoke(apiKeyId: string): Promise<void>;
  };
  readonly tenantHandovers: TenantHandoverClient;
  readonly recordings: {
    list(input?: ListRecordingsInput): Promise<RecordingList>;
    get(recordingId: string): Promise<Recording>;
    requestExport(recordingId: string): Promise<RecordingExportRequestAcceptedResponse>;
    createDownloadURL(recordingId: string, input: CreateRecordingDownloadURLInput): Promise<RecordingDownloadURL>;
  };
  readonly publicInvites: {
    get(spaceId: string): Promise<SpacePublicInvite>;
    update(spaceId: string, input: UpdateSpacePublicInviteInput): Promise<SpacePublicInvite>;
    rotate(spaceId: string, options?: ChalkIdempotencyOptions): Promise<SpacePublicInvite>;
  };
  readonly publicAdmissionRequests: {
    list(spaceId: string, input?: ListPublicAdmissionRequestsInput): Promise<PublicAdmissionRequestPage>;
    approve(spaceId: string, requestHandle: string, options?: ChalkIdempotencyOptions): Promise<PublicAdmissionRequest>;
    deny(spaceId: string, requestHandle: string, options?: ChalkIdempotencyOptions): Promise<PublicAdmissionRequest>;
  };
};
