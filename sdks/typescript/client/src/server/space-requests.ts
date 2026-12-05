import type { ServerSchemas } from "./resource-types.js";
import type { CreateSpaceInput, UpdateSpaceInput } from "./types.js";

// Lists every request field, so check-types fails when the API gains a Space setting this mapping lacks.
type EveryField<Request> = { readonly [Field in keyof Request]-?: unknown };

export function createSpaceRequest(input: CreateSpaceInput) {
  return {
    default_episode_duration_seconds: input.defaultEpisodeDurationSeconds,
    focus: input.focus,
    linger_window_seconds: input.lingerWindowSeconds,
    maximum_episode_duration_seconds: input.maximumEpisodeDurationSeconds,
    media_plane: input.mediaPlane,
    name: input.name,
    slug: input.slug,
    admission_policy: input.admissionPolicy,
    metadata: input.metadata,
    recording_policy: input.recordingPolicy,
    recurring_policy: input.recurringPolicy,
    transcript_language: input.transcriptLanguage,
    transcription_policy: input.transcriptionPolicy,
  } satisfies ServerSchemas["CreateSpaceRequest"] & EveryField<ServerSchemas["CreateSpaceRequest"]>;
}
export function updateSpaceRequest(input: UpdateSpaceInput) {
  return {
    admission_policy: input.admissionPolicy,
    default_episode_duration_seconds: input.defaultEpisodeDurationSeconds,
    focus: input.focus,
    linger_window_seconds: input.lingerWindowSeconds,
    maximum_episode_duration_seconds: input.maximumEpisodeDurationSeconds,
    media_plane: input.mediaPlane,
    metadata: input.metadata,
    name: input.name,
    recording_policy: input.recordingPolicy,
    recurring_policy: input.recurringPolicy,
    slug: input.slug,
    transcript_language: input.transcriptLanguage,
    transcription_policy: input.transcriptionPolicy,
  } satisfies ServerSchemas["UpdateSpaceRequest"] & EveryField<ServerSchemas["UpdateSpaceRequest"]>;
}
