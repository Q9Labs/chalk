import { expect, it } from "vitest";
import { buildStageItems } from "./build-stage-items";
import { choosePrimary, type PrimaryContext } from "./stage-items";

const context: PrimaryContext = { layout: "focus", pinnedId: null, lastSpeakerId: null, seenAt: new Map() };

it("leads Spotlight with someone present, not someone reconnecting, even when the reconnecting person spoke last", () => {
  const items = buildStageItems(
    [
      { id: "me", displayName: "Alex", isLocal: true },
      { id: "eli", displayName: "Eli", isReconnecting: true, isActiveSpeaker: true },
      { id: "nora", displayName: "Nora" },
    ],
    false,
  );
  expect(choosePrimary(items, { ...context, lastSpeakerId: "eli" })?.id).toBe("nora");
});

it("still leads with a reconnecting person when they are pinned", () => {
  const items = buildStageItems(
    [
      { id: "eli", displayName: "Eli", isReconnecting: true },
      { id: "nora", displayName: "Nora" },
    ],
    false,
  );
  expect(choosePrimary(items, { ...context, pinnedId: "eli" })?.id).toBe("eli");
});

it("puts a Document on the stage without turning it into a screen share", () => {
  const items = buildStageItems([{ id: "me", displayName: "Alex", isLocal: true }], false, [{ documentId: "doc", presenterId: "me", page: 1, zoom: 100, startedAtMs: 1 }]);
  expect(items.find((item) => item.id === "document:doc")).toMatchObject({ kind: "document" });
  expect(items.some((item) => item.kind === "screen-share")).toBe(false);
});

it("leads with the newest of a screen share and the file on the Board", () => {
  const items = buildStageItems(
    [
      { id: "me", displayName: "Alex", isLocal: true, isScreenSharing: true },
      { id: "nora", displayName: "Nora" },
    ],
    true,
    [{ documentId: "doc", presenterId: "nora", page: 1, zoom: 100, startedAtMs: 2 }],
  );
  const seenAt = new Map([
    ["screen-share:me", 1],
    ["document:doc", 2],
    ["whiteboard", 3],
  ]);
  expect(choosePrimary(items, { ...context, seenAt })?.id).toBe("document:doc");
  expect(choosePrimary(items, { ...context, seenAt: new Map([...seenAt, ["screen-share:me", 4]]) })?.id).toBe("screen-share:me");
  // A file on the Board is the Board, so an old pin on the blank board no longer has a tile to lead with.
  expect(choosePrimary(items, { ...context, pinnedId: "whiteboard", seenAt })?.id).toBe("document:doc");
});

it("keeps one Board on the Stage: the newest file replaces the blank board, and removing it brings the board back", () => {
  const people = [{ id: "me", displayName: "Alex", isLocal: true }];
  const older = { documentId: "old", presenterId: "nora", page: 2, zoom: 100, startedAtMs: 1 };
  const newer = { documentId: "new", presenterId: "me", page: 1, zoom: 100, startedAtMs: 5 };
  const board = (open: boolean, documents: Parameters<typeof buildStageItems>[2]) =>
    buildStageItems(people, open, documents)
      .filter((item) => item.kind !== "participant")
      .map((item) => item.id);
  expect(board(true, [older, newer])).toEqual(["document:new"]);
  expect(board(false, [older])).toEqual(["document:old"]);
  expect(board(true, [])).toEqual(["whiteboard"]);
  expect(board(false, [])).toEqual([]);
});
