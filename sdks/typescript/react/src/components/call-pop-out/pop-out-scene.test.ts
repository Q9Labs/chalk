import { describe, expect, it } from "vitest";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { screenShareItemId } from "../stage/stage-items";
import { popOutScene } from "./pop-out-scene";

const self: Participant = { id: "me", displayName: "Hasan", isLocal: true, isVideoEnabled: true };
const teacher: Participant = { id: "t", displayName: "Ms Rahman", isVideoEnabled: true };
const student: Participant = { id: "s", displayName: "Omar", isVideoEnabled: false };
const quiet: Participant = { id: "q", displayName: "Aisha", isVideoEnabled: false };
const sharing: Participant = { ...teacher, isScreenSharing: true, screenSharePublicationId: "screen-1" };

describe("popOutScene", () => {
  it("shows the local person alone while nobody else is here", () => {
    expect(popOutScene([self], null, null)).toEqual({ kind: "alone", self });
  });

  it("never seats the local person's other device as someone else in the call", () => {
    const ownTablet: Participant = { id: "me-2", displayName: "Hasan", isOwnDevice: true };
    expect(popOutScene([self, ownTablet], null, null).kind).toBe("alone");
  });

  it("seats everyone else, in the call's order, and never the local person", () => {
    expect(popOutScene([self, teacher, student, quiet], null, null)).toEqual({ kind: "gallery", people: [teacher, student, quiet] });
  });

  it("puts a remote shared screen beside the remote speaker", () => {
    const speaking = { ...student, isActiveSpeaker: true };
    expect(popOutScene([self, sharing, speaking], null, null)).toEqual({ kind: "gallery", people: [sharing, speaking], share: { presenter: sharing, speaker: speaking } });
  });

  it("keeps the last remote speaker beside a share in silence, then falls back to the presenter", () => {
    expect(popOutScene([self, sharing, student], null, "s")).toMatchObject({ share: { speaker: student } });
    expect(popOutScene([self, sharing, student], null, null)).toMatchObject({ share: { speaker: sharing } });
  });

  it("never puts the local person beside a share, even while they speak", () => {
    expect(popOutScene([{ ...self, isActiveSpeaker: true }, sharing], null, "me")).toMatchObject({ share: { speaker: sharing } });
  });

  it("shows the shared screen the person pinned when two people share", () => {
    const nora: Participant = { id: "n", displayName: "Nora", isScreenSharing: true, screenSharePublicationId: "pub-n" };
    const sofia: Participant = { id: "f", displayName: "Sofia", isScreenSharing: true, screenSharePublicationId: "pub-f" };
    expect(popOutScene([self, nora, sofia], screenShareItemId("f"), null)).toMatchObject({ share: { presenter: sofia } });
  });

  it("lets a pinned person win over a share", () => {
    expect(popOutScene([self, sharing, { ...student, isActiveSpeaker: true }, quiet], "q", null)).toEqual({ kind: "pinned", tile: quiet });
  });

  it("keeps the gallery while the local person presents, and ignores pins on them or on content", () => {
    const presentingSelf: Participant = { ...self, isScreenSharing: true, screenSharePublicationId: "mine" };
    expect(popOutScene([presentingSelf, teacher, student], "me", null)).toEqual({ kind: "gallery", people: [teacher, student] });
    expect(popOutScene([self, teacher], "document-7", null)).toEqual({ kind: "gallery", people: [teacher] });
  });
});
