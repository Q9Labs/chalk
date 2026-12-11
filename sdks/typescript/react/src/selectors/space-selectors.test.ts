import { expect, it } from "vitest";
import type { LocalMedia, Participant, ParticipantFocus } from "@q9labsai/chalk-client";
import { effectiveFocus, toVideoParticipants } from "./space-selectors";

function person(id: string, identityId: string, focus: ParticipantFocus | undefined, state: Participant["presence"]["state"] = "connected"): Participant {
  return {
    identityId,
    participantId: id,
    displayName: id,
    role: "collaborator",
    eligibleRoles: [],
    capabilities: [],
    handRaised: false,
    media: { microphone: "inactive", camera: "inactive", screenShare: "inactive" },
    presence: { state, speaking: false, activeSpeaker: false },
    focus,
  };
}

it("shows a same-identity person as active while any connected device is active", () => {
  const phone = person("phone", "person", { appState: "background" });
  const laptop = person("laptop", "person", { appState: "active" });
  expect(effectiveFocus(phone, [phone, laptop])?.appState).toBe("active");
});

it("keeps away state when the other device is disconnected, another person, or also away", () => {
  const phone = person("phone", "person", { appState: "background" });
  const disconnected = person("laptop", "person", { appState: "active" }, "disconnected");
  const otherPerson = person("other", "someone-else", { appState: "active" });
  const alsoAway = person("tablet", "person", { appState: "inactive" });
  expect(effectiveFocus(phone, [phone, disconnected])?.appState).toBe("background");
  expect(effectiveFocus(phone, [phone, otherPerson])?.appState).toBe("background");
  expect(effectiveFocus(phone, [phone, alsoAway])?.appState).toBe("background");
});

it("shows the person, not a frozen frame, for a camera that Data Saver holds back", () => {
  const live = (id: string) => ({ ...person(id, id, undefined), media: { microphone: "inactive", camera: "active", screenShare: "inactive" } }) as Participant;
  const track = { readyState: "live", enabled: true } as MediaStreamTrack;
  const off = (source: LocalMedia["source"]): LocalMedia => ({ source, state: "disabled", track: null });
  const tiles = toVideoParticipants(
    [live("speaker"), live("listener")],
    [
      { participantId: "speaker", source: "camera", publicationId: "camera-speaker", track },
      { participantId: "listener", source: "camera", publicationId: "camera-listener", track, heldForDataSaver: true },
    ],
    "me",
    "Me",
    { microphone: off("microphone"), camera: off("camera"), screen: off("screen") },
  );
  expect(tiles.filter((tile) => !tile.isLocal).map((tile) => [tile.id, tile.isVideoEnabled])).toEqual([
    ["speaker", true],
    ["listener", false],
  ]);
});
