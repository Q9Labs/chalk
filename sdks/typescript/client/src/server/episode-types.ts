import type { PageInput, ServerSchemas } from "./resource-types.js";

export type CreateEpisodeInput = {
  readonly metadata?: unknown;
  readonly startedAt?: string | null;
};
export type Episode = ServerSchemas["Episode"];
export type EpisodeAttendance = ServerSchemas["EpisodeAttendance"];
export type EpisodeDeadline = ServerSchemas["EpisodeDeadline"];
export type EpisodeEnd = ServerSchemas["EpisodeEnd"];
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
