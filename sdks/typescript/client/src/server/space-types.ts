import type { ServerSchemas } from "./resource-types.js";

export type RecordingPolicy = "disabled" | "manual" | "automatic";
export type TranscriptionPolicy = "disabled" | "on_demand" | "automatic";
export type SpaceAdmissionPolicy = {
  readonly mode: "open" | "knock";
  readonly [key: string]: unknown;
};
export type SpaceFocusSettings = ServerSchemas["Space"]["focus"];
export type TranscriptLanguage = NonNullable<ServerSchemas["Space"]["transcript_language"]>;
export type CreateSpaceInput = {
  readonly admissionPolicy?: SpaceAdmissionPolicy;
  readonly defaultEpisodeDurationSeconds: number;
  readonly focus?: ServerSchemas["CreateSpaceRequest"]["focus"];
  readonly lingerWindowSeconds: number;
  readonly maximumEpisodeDurationSeconds: number;
  readonly mediaPlane?: ServerSchemas["CreateSpaceRequest"]["media_plane"];
  readonly metadata?: ServerSchemas["CreateSpaceRequest"]["metadata"];
  readonly name: string;
  readonly recordingPolicy?: RecordingPolicy;
  readonly recurringPolicy?: ServerSchemas["CreateSpaceRequest"]["recurring_policy"];
  readonly slug: string;
  readonly transcriptLanguage?: ServerSchemas["CreateSpaceRequest"]["transcript_language"];
  readonly transcriptionPolicy?: TranscriptionPolicy;
};
export type UpdateSpaceInput = {
  readonly admissionPolicy?: SpaceAdmissionPolicy;
  readonly defaultEpisodeDurationSeconds?: ServerSchemas["UpdateSpaceRequest"]["default_episode_duration_seconds"];
  readonly focus?: ServerSchemas["UpdateSpaceRequest"]["focus"];
  readonly lingerWindowSeconds?: ServerSchemas["UpdateSpaceRequest"]["linger_window_seconds"];
  readonly maximumEpisodeDurationSeconds?: ServerSchemas["UpdateSpaceRequest"]["maximum_episode_duration_seconds"];
  readonly mediaPlane?: ServerSchemas["UpdateSpaceRequest"]["media_plane"];
  readonly metadata?: ServerSchemas["UpdateSpaceRequest"]["metadata"];
  readonly name?: ServerSchemas["UpdateSpaceRequest"]["name"];
  readonly recordingPolicy?: RecordingPolicy;
  readonly recurringPolicy?: ServerSchemas["UpdateSpaceRequest"]["recurring_policy"];
  readonly slug?: ServerSchemas["UpdateSpaceRequest"]["slug"];
  readonly transcriptLanguage?: ServerSchemas["UpdateSpaceRequest"]["transcript_language"];
  readonly transcriptionPolicy?: TranscriptionPolicy;
};
