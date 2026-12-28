import type { TranscriptLanguage } from "@chalk/transcript-language";
import type { Tenant } from "@q9labsai/chalk-client/effect";

export type AllowedWebsitesDTO = { allowedWebsites: readonly string[] };
export type TranscriptLanguageSettingsDTO = { transcriptLanguage: TranscriptLanguage };
export type RecordingRenderSettingsDTO = { recordingRenderMode: Tenant["recording_render_mode"] };
export type RecordingChatSettingsDTO = { recordingChat: Tenant["recording_chat"] };
