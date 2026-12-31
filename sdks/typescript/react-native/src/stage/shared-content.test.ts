import { expect, it } from "vitest";
import { nextSharedLead, noSharedLead, sharedContent } from "./shared-content";

const file = { kind: "file", documentId: "worksheet" };
const screen = { kind: "screen", sharerId: "teacher" };

it("puts a file in the blank board's place until it is removed", () => {
  const shown = nextSharedLead(noSharedLead, "worksheet", null);
  expect(sharedContent(shown, true)).toEqual(file);
  expect(sharedContent(shown, false)).toEqual(file);
  const removed = nextSharedLead(shown, null, null);
  expect(sharedContent(removed, true)).toEqual({ kind: "board" });
  expect(sharedContent(removed, false)).toBeNull();
});

it("shows whichever came last, a file or a screen, and the other once that one stops", () => {
  const sharing = nextSharedLead(noSharedLead, null, "teacher");
  const withFile = nextSharedLead(sharing, "worksheet", "teacher");
  expect(sharedContent(withFile, false)).toEqual(file);
  expect(sharedContent(nextSharedLead(withFile, null, "teacher"), false)).toEqual(screen);

  const fileFirst = nextSharedLead(nextSharedLead(noSharedLead, "worksheet", null), "worksheet", "teacher");
  expect(sharedContent(fileFirst, false)).toEqual(screen);
  expect(sharedContent(nextSharedLead(fileFirst, "worksheet", null), false)).toEqual(file);
});

it("keeps the board in front of a shared screen when no file is up", () => {
  expect(sharedContent(nextSharedLead(noSharedLead, null, "teacher"), true)).toEqual({ kind: "board" });
});

it("shows someone who joins late the file", () => {
  expect(sharedContent(nextSharedLead(noSharedLead, "worksheet", "teacher"), false)).toEqual(file);
});
