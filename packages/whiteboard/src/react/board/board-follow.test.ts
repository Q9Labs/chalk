import { describe, expect, it } from "vitest";
import { FollowViewVersions, cameraForPen, followPen, sameView } from "./board-follow";
import { cameraForView, type Camera } from "./board-model";

const viewport = { width: 1000, height: 600 };
const camera: Camera = { scrollX: 0, scrollY: 0, zoom: 1 };
const onScreen = (pen: { x: number; y: number }, at: Camera) => ({ x: (pen.x + at.scrollX) * at.zoom, y: (pen.y + at.scrollY) * at.zoom });

describe("cameraForPen", () => {
  it("keeps the board still while the followed pen writes in the middle of the screen", () => {
    // Video evidence: a follower's board slid under every stroke of a word written mid-board.
    for (const x of [300, 420, 560, 700]) expect(cameraForPen({ x, y: 300 }, camera, viewport)).toBeNull();
  });

  it("moves only enough to bring a pen near the edge back inside, keeping the zoom", () => {
    // At 125% the pen at x 780 sits at 975 px of a 1000 px screen, inside the 12% edge band.
    const next = cameraForPen({ x: 780, y: 300 }, { ...camera, zoom: 1.25 }, viewport);
    expect(next).not.toBeNull();
    expect(next?.zoom).toBe(1.25);
    expect(onScreen({ x: 780, y: 300 }, next!).x).toBeCloseTo(880, 5);
    expect(onScreen({ x: 780, y: 300 }, next!).y).toBeCloseTo(375, 5);
    const left = cameraForPen({ x: 20, y: 30 }, camera, viewport);
    expect(onScreen({ x: 20, y: 30 }, left!)).toEqual({ x: 120, y: 72 });
  });

  it("centres a pen that is off the follower's screen", () => {
    const pen = { x: 2400, y: -900 };
    expect(cameraForPen(pen, camera, viewport)).toEqual(cameraForView({ ...pen, width: 0, height: 0 }, viewport, 1));
    const next = cameraForPen(pen, camera, viewport)!;
    expect(onScreen(pen, next)).toEqual({ x: 500, y: 300 });
  });

  it("does nothing before the board has a size", () => {
    expect(cameraForPen({ x: 5000, y: 5000 }, camera, { width: 0, height: 0 })).toBeNull();
  });
});

describe("followPen", () => {
  it("moves the follower's camera only when the pen needs it, as a follow move", () => {
    const moves: { target: Camera; animate: boolean; source?: "follow" }[] = [];
    const follower = { cameraRef: { current: camera }, viewportRef: { current: viewport }, move: (target: Camera, animate: boolean, source?: "follow") => moves.push({ target, animate, source }) };
    followPen(follower, { x: 500, y: 300 });
    expect(moves).toEqual([]);
    followPen(follower, { x: 990, y: 300 });
    expect(moves).toEqual([{ target: cameraForPen({ x: 990, y: 300 }, camera, viewport), animate: false, source: "follow" }]);
  });
});

describe("sameView", () => {
  it("treats a heartbeat that repeats the view as the same view and a pan as a new one", () => {
    const view = { x: 10, y: 20, width: 1000, height: 600 };
    expect(sameView(view, { ...view, x: 10.2 })).toBe(true);
    expect(sameView(view, { ...view, x: 60 })).toBe(false);
    expect(sameView(view, { ...view, width: 1200 })).toBe(false);
  });
});

describe("FollowViewVersions", () => {
  const view = { x: 0, y: 0, width: 1189, height: 816, ownerId: "owner", ownerSequence: 1 };

  it("knows a heartbeat that repeats the followed view after a snapshot of the same scene", () => {
    // Live evidence: each stroke sent the follower a snapshot of the same scene, then the teacher's unchanged view
    // (same owner sequence). Starting the versions over made that view new, and the board jumped to the pen.
    const versions = new FollowViewVersions();
    versions.snapshot({ sceneId: "scene", sceneGeneration: "1" });
    expect(versions.rememberFollowed(view, "teacher")).toBe(false);
    for (let stroke = 0; stroke < 3; stroke += 1) {
      versions.snapshot({ sceneId: "scene", sceneGeneration: "1" });
      expect(versions.isNew(view, "teacher")).toBe(true);
      expect(versions.rememberFollowed(view, "teacher")).toBe(true);
    }
    expect(versions.rememberFollowed({ ...view, x: 400, ownerSequence: 2 }, "teacher")).toBe(false);
  });

  it("forgets the followed views for a new scene and for someone who left", () => {
    const versions = new FollowViewVersions();
    versions.snapshot({ sceneId: "scene" });
    versions.rememberFollowed(view, "teacher");
    versions.snapshot({ sceneId: "scene", sceneGeneration: "2" });
    expect(versions.rememberFollowed(view, "teacher")).toBe(false);
    versions.forgetParticipant("teacher");
    expect(versions.isNew(view, "teacher")).toBe(true);
    expect(versions.rememberFollowed(view, "teacher")).toBe(false);
  });

  it("adds up a slow pan: each small move is measured from the view last applied, not the last one received", () => {
    // Review finding: at 400% zoom a one-pixel pan moves the view 0.25 board units. Measured from the last received view,
    // every such step stays under the tolerance and the follower never moves.
    const versions = new FollowViewVersions();
    expect(versions.rememberFollowed(view, "teacher")).toBe(false);
    expect(versions.rememberFollowed({ ...view, x: 0.25, ownerSequence: 2 }, "teacher")).toBe(true);
    expect(versions.rememberFollowed({ ...view, x: 0.5, ownerSequence: 3 }, "teacher")).toBe(false);
    expect(versions.rememberFollowed({ ...view, x: 0.75, ownerSequence: 4 }, "teacher")).toBe(true);
    expect(versions.rememberFollowed({ ...view, x: 0.75, ownerSequence: 4 }, "teacher")).toBe(true);
  });

  it("applies a forced view even when it repeats the one shown, and measures from it after", () => {
    const versions = new FollowViewVersions();
    versions.rememberFollowed(view, "teacher");
    expect(versions.rememberFollowed({ ...view, x: 0.3 }, "teacher", true)).toBe(false);
    expect(versions.rememberFollowed({ ...view, x: 0.7, ownerSequence: 2 }, "teacher")).toBe(true);
    expect(versions.rememberFollowed({ ...view, x: 0.8, ownerSequence: 3 }, "teacher")).toBe(false);
  });

  it("still keeps view versions: an older view is not new", () => {
    const versions = new FollowViewVersions();
    versions.rememberFollowed({ ...view, ownerSequence: 3 }, "teacher");
    expect(versions.isNew({ ...view, ownerSequence: 2 }, "teacher")).toBe(false);
    expect(versions.isNew({ ...view, ownerSequence: 4 }, "teacher")).toBe(true);
  });
});
