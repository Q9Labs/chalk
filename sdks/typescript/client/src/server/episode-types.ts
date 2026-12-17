import type { PageInput, ServerSchemas } from "./resource-types.js";

export type CreateEpisodeInput = {
  readonly metadata?: unknown;
  readonly startedAt?: string | null;
  /**
   * Where the class's people are, as an ISO 3166-1 alpha-2 code such as `"SA"` or `"GB"`, so Chalk starts
   * the call on the media node nearest them instead of near your server. Alpha-3 codes (`"SAU"`), English
   * names (`"Saudi Arabia"`) and the short forms `"KSA"`, `"UAE"`, `"UK"` and `"USA"` work too. A value
   * Chalk does not recognize never fails the call: it is placed as if you sent none, and Chalk logs it.
   */
  readonly country?: string;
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
