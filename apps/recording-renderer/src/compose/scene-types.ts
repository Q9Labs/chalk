import type { AnnotationOverlay, Ink } from "./annotation-timeline.js";
import type { SceneCard } from "./cards.js";
import type { SceneMessage } from "./chat.js";
import type { Rect } from "./layout.js";
import type { PageView } from "./presented-files.js";

export interface SceneParticipant {
  readonly id: string;
  readonly displayName: string;
  readonly handRaised: boolean;
  readonly speaking: boolean;
  readonly avatarAssetId?: string;
}

export type VideoFit = "cover" | "contain";

export interface SceneVideo {
  readonly sourceId: string;
  readonly fit: VideoFit;
}

export type SceneTile =
  | { readonly kind: "participant"; readonly rect: Rect; readonly participant: SceneParticipant; readonly prominent: boolean; readonly video?: SceneVideo }
  | { readonly kind: "screen_share"; readonly rect: Rect; readonly participant: SceneParticipant; readonly video?: SceneVideo; readonly annotation?: AnnotationOverlay }
  | { readonly kind: "whiteboard"; readonly rect: Rect; readonly stateAssetId: string; readonly revision: number; readonly board?: BoardView }
  | { readonly kind: "document"; readonly rect: Rect; readonly pageAssetId: string; readonly view?: PageView; readonly ink?: Ink }
  | { readonly kind: "more"; readonly rect: Rect; readonly count: number };

/** The part of a whiteboard to show, in board units. While the view moves, every frame is cut from one drawing of `region`. */
export interface BoardView {
  readonly view: Rect;
  readonly region: Rect;
  /** The width of the closest view the drawing serves, which sets how sharp it is. */
  readonly closest: number;
}

/** An AI agent's card beside the lesson. */
export interface SceneCardTile extends SceneCard {
  readonly rect: Rect;
  readonly senderName: string;
}

export interface SceneReaction {
  readonly value: string;
  readonly displayName: string;
}

export interface SceneFace {
  readonly rect: Rect;
  readonly participant: SceneParticipant;
  readonly video?: SceneVideo;
}

/** The class's name on its own: the opening, and any stretch with nobody in the room. */
export interface SceneTitle {
  readonly name: string;
  readonly detail?: string;
  readonly logoAssetId?: string;
  readonly faces: readonly SceneFace[];
}

/** Everything the painter draws for a span of frames. Equal scenes paint identically. */
export interface Scene {
  readonly title?: SceneTitle;
  readonly tiles: readonly SceneTile[];
  readonly reactions: readonly SceneReaction[];
  /** Oldest first. */
  readonly messages: readonly SceneMessage[];
  readonly card?: SceneCardTile;
}

/** Frames [startFrame, endFrame) share one scene. */
export interface SceneSpan {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly sceneKey: string;
  readonly scene: Scene;
}
