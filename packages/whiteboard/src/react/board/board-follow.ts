import { ChalkWhiteboardViewVersions } from "@q9labsai/chalk-client";
import type { WhiteboardView } from "../../collab/view";
import { cameraForView, type Camera, type Viewport } from "./board-model";
import { toScreen } from "./board-pointers";

type ViewRectangle = Pick<WhiteboardView, "x" | "y" | "width" | "height">;
type FollowCamera = {
  readonly cameraRef: { readonly current: Camera };
  readonly viewportRef: { readonly current: Viewport };
  readonly move: (target: Camera, animate: boolean, source?: "follow") => void;
};

/** The share of each screen edge a followed pen may enter before the follower's board moves. */
const FOLLOW_PEN_MARGIN = 0.12;

/**
 * Where a follower's camera goes so the followed person's pen stays in sight, or null to stay put. While the pen is in the
 * comfortable middle of the follower's screen the board does not move, so writing never slides it. Near an edge the board
 * moves only enough to bring the pen back inside; a pen off screen is centred.
 */
export function cameraForPen(pen: { readonly x: number; readonly y: number }, camera: Camera, viewport: Viewport, margin = FOLLOW_PEN_MARGIN): Camera | null {
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  const screen = toScreen(camera, pen);
  if (screen.x < 0 || screen.y < 0 || screen.x > viewport.width || screen.y > viewport.height) return cameraForView({ x: pen.x, y: pen.y, width: 0, height: 0 }, viewport, camera.zoom);
  const nudge = (position: number, size: number) => {
    const inset = size * margin;
    return position < inset ? inset - position : position > size - inset ? size - inset - position : 0;
  };
  const dx = nudge(screen.x, viewport.width);
  const dy = nudge(screen.y, viewport.height);
  if (dx === 0 && dy === 0) return null;
  return { zoom: camera.zoom, scrollX: camera.scrollX + dx / camera.zoom, scrollY: camera.scrollY + dy / camera.zoom };
}

/** Keeps a followed pen in sight without sliding the board under every stroke. */
export function followPen(camera: FollowCamera, pen: { readonly x: number; readonly y: number }): void {
  const next = cameraForPen(pen, camera.cameraRef.current, camera.viewportRef.current);
  if (next) camera.move(next, false, "follow");
}

/** Two shared views show the same part of the board. A view repeated by a heartbeat is not a move. */
export function sameView(left: ViewRectangle, right: ViewRectangle): boolean {
  return Math.abs(left.x - right.x) < 0.5 && Math.abs(left.y - right.y) < 0.5 && Math.abs(left.width - right.width) < 0.5 && Math.abs(left.height - right.height) < 0.5;
}

/**
 * View versions, plus the view each followed person last moved this board to. A follower is sent a fresh snapshot of the
 * same scene after each remote stroke and the versions start over with it, so the followed person's next heartbeat looks
 * new. It repeats the same view, which is no reason to move: only a new scene forgets the views.
 */
export class FollowViewVersions extends ChalkWhiteboardViewVersions {
  readonly #followed = new Map<string, ViewRectangle>();
  #scene: string | null = null;

  /**
   * Remembers the view's version; true when this board already shows that part of the board and need not move. Otherwise, or
   * when forced, the view becomes the one this board shows. Only an applied view moves that mark, so slow pans add up.
   */
  rememberFollowed(view: WhiteboardView, participantId: string, force = false): boolean {
    this.remember(view, participantId);
    const shown = this.#followed.get(participantId);
    if (!force && shown !== undefined && sameView(shown, view)) return true;
    this.#followed.set(participantId, { x: view.x, y: view.y, width: view.width, height: view.height });
    return false;
  }

  override forgetParticipant(participantId: string): void {
    super.forgetParticipant(participantId);
    this.#followed.delete(participantId);
  }

  /** A snapshot starts the versions over. The followed views stay unless it is another scene. */
  snapshot(scene: { readonly sceneId: string; readonly sceneGeneration?: string }): void {
    this.clear();
    const key = `${scene.sceneId}:${scene.sceneGeneration ?? ""}`;
    if (key !== this.#scene) this.#followed.clear();
    this.#scene = key;
  }
}
