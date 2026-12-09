// fallow-ignore-file unused-file -- a type-level contract file that nothing imports; the typecheck reads it.
import type { ChatUploadFile, ClientEventMap } from "@q9labsai/chalk-client";
import type { ChalkProps, SpaceLayout } from "./components/chalk/Chalk";
import type { ChalkThemeTokens } from "./theme";
import * as bindings from "./index";
type Assert<TCondition extends true> = TCondition;
type Equal<TLeft, TRight> = (<T>() => T extends TLeft ? 1 : 2) extends <T>() => T extends TRight ? 1 : 2 ? true : false;
type PublicHooks = Extract<keyof typeof bindings, `use${string}`>;
type ExpectedHooks = "useSpaceClient" | "useConnection" | "useSelf" | "useParticipants" | "useMedia" | "useScreenShare" | "useOffline" | "useChat" | "useReactions" | "useRecording" | "useWhiteboard" | "useCan" | "useAgents" | "usePreJoinDevices";
type ExpectedLayout = "focus" | "grid";
type ExpectedTokenKeys =
  | "canvas"
  | "surface"
  | "raised"
  | "hover"
  | "pressed"
  | "tile"
  | "popover"
  | "line"
  | "lineStrong"
  | "text"
  | "textStrong"
  | "mutedText"
  | "softText"
  | "danger"
  | "dangerHover"
  | "dangerPressed"
  | "dangerText"
  | "positive"
  | "warning"
  | "accent"
  | "wash"
  | "washStrong"
  | "chrome"
  | "stage"
  | "accentText"
  | "dangerSurface"
  | "focus"
  | "shadow"
  | "overlay"
  | "overlayStrong"
  | "overlayHover"
  | "onOverlay"
  | "overlayWarning"
  | "overlayDanger"
  | "scrim";
type ExpectedChalkProps =
  | "shareUrl"
  | "onReportProblem"
  | "onOpenReportProblem"
  | "reportUnavailableReason"
  | "client"
  | "space"
  | "getAccess"
  | "defaults"
  | "displayName"
  | "features"
  | "screenAnnotation"
  | "theme"
  | "onColorSchemeChange"
  | "pickChatFiles"
  | "spaceName"
  | "layout"
  | "onLayoutChange"
  | "onRejoin"
  | "onHome"
  | "timeLimit"
  | "terminalState"
  | "inviteLink"
  | "callLinkOpen"
  | "onJoined"
  | "onLeft"
  | "onEpisodeEnded"
  | "onParticipantJoined"
  | "onParticipantLeft"
  | "onScreenShareStarted"
  | "onScreenShareStopped"
  | "onError";
type HooksAreClosed = Assert<Equal<PublicHooks, ExpectedHooks>>;
type LayoutIsCanonical = Assert<Equal<SpaceLayout, ExpectedLayout>>;
type TokensAreClosed = Assert<Equal<keyof ChalkThemeTokens, ExpectedTokenKeys>>;
type ErrorMirrorsClientEvent = Assert<Equal<NonNullable<ChalkProps["onError"]>, (event: ClientEventMap["error"]) => void>>;
type ChatFilePickerMirrorsClientType = Assert<Equal<NonNullable<ChalkProps["pickChatFiles"]>, () => Promise<readonly ChatUploadFile[]>>>;
type NoLegacyStylingProp = Assert<Equal<Extract<keyof ChalkProps, "className" | "containerClassName">, never>>;
type ChalkPropsAreClosed = Assert<Equal<keyof ChalkProps, ExpectedChalkProps>>;
export type PublicSurfaceContract = [HooksAreClosed, LayoutIsCanonical, TokensAreClosed, ErrorMirrorsClientEvent, ChatFilePickerMirrorsClientType, NoLegacyStylingProp, ChalkPropsAreClosed];
export {};
