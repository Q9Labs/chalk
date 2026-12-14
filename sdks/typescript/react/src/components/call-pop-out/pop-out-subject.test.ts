import { describe, expect, it } from "vitest";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { screenShareItemId } from "../stage/stage-items";
import { popOutSubject } from "./pop-out-subject";

const self: Participant = { id: "me", displayName: "Hasan", isLocal: true, isVideoEnabled: true };
const teacher: Participant = { id: "t", displayName: "Ms Rahman", isVideoEnabled: true };
const student: Participant = { id: "s", displayName: "Omar", isVideoEnabled: false };
const quiet: Participant = { id: "q", displayName: "Aisha", isVideoEnabled: false };

describe("popOutSubject", () => {
  it("shows the local person alone while nobody else is here", () => {
    expect(popOutSubject([self], null, null)).toEqual({ kind: "alone", tile: self });
  });

  it("never shows the local person's other device as the other side of the call", () => {
    const ownTablet: Participant = { id: "me-2", displayName: "Hasan", isOwnDevice: true };
    expect(popOutSubject([self, ownTablet], null, null).kind).toBe("alone");
  });

  it("shows the shared screen the person pinned when two people share", () => {
    const nora: Participant = { id: "n", displayName: "Nora", isScreenSharing: true, screenSharePublicationId: "pub-n" };
    const sofia: Participant = { id: "f", displayName: "Sofia", isScreenSharing: true, screenSharePublicationId: "pub-f" };
    expect(popOutSubject([self, nora, sofia], screenShareItemId("f"), null)).toEqual({ kind: "screen", tile: sofia });
  });

  it("follows the active speaker", () => {
    expect(popOutSubject([self, teacher, { ...student, isActiveSpeaker: true }], null, null)).toEqual({ kind: "person", tile: { ...student, isActiveSpeaker: true } });
  });

  it("keeps the last person shown when the room goes quiet, instead of jumping to someone with a camera", () => {
    expect(popOutSubject([self, teacher, student], null, "s").tile?.id).toBe("s");
  });

  it("falls back to someone with their camera on, then to anyone", () => {
    expect(popOutSubject([self, student, teacher], null, null).tile?.id).toBe("t");
    expect(popOutSubject([self, quiet, student], null, null).tile?.id).toBe("q");
  });

  it("puts a remote shared screen ahead of the speaker", () => {
    const sharing: Participant = { ...teacher, isScreenSharing: true, screenSharePublicationId: "screen-1" };
    expect(popOutSubject([self, sharing, { ...student, isActiveSpeaker: true }], null, null)).toEqual({ kind: "screen", tile: sharing });
  });

  it("lets a pin win over the screen and the speaker", () => {
    const sharing: Participant = { ...teacher, isScreenSharing: true, screenSharePublicationId: "screen-1" };
    expect(popOutSubject([self, sharing, { ...student, isActiveSpeaker: true }, quiet], "q", null)).toEqual({ kind: "person", tile: quiet });
  });

  it("ignores a pin on the local person or on content, and does not show the local person's own share", () => {
    const sharingSelf: Participant = { ...self, isScreenSharing: true, screenSharePublicationId: "mine" };
    expect(popOutSubject([sharingSelf, teacher], "me", null)).toEqual({ kind: "person", tile: teacher });
    expect(popOutSubject([self, teacher], "document-7", null).tile?.id).toBe("t");
  });
});
