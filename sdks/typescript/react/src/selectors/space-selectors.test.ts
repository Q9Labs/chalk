import { expect, it } from "vitest";
import type { LocalMedia, MediaSource, Participant, ParticipantFocus, RemoteMedia } from "@q9labsai/chalk-client";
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

const OFF: Readonly<Record<MediaSource, LocalMedia>> = {
  microphone: { source: "microphone", state: "disabled", track: null },
  camera: { source: "camera", state: "disabled", track: null },
  screen: { source: "screen", state: "disabled", track: null },
};
const remote = (source: RemoteMedia["source"], track: Partial<MediaStreamTrack> = {}, extra: Partial<RemoteMedia> = {}): RemoteMedia => ({ participantId: "nora", source, publicationId: source, track: { readyState: "live", muted: false, ...track } as MediaStreamTrack, ...extra });

/** Whether Nora's tile says she is reconnecting, with her microphone and camera on unless `media` says otherwise. */
function reconnecting(remoteMedia: readonly RemoteMedia[], state: Participant["presence"]["state"] = "disconnected", media: Partial<Participant["media"]> = {}) {
  const nora: Participant = { ...person("nora", "nora", undefined, state), media: { microphone: "active", camera: "active", screenShare: "inactive", ...media } };
  return toVideoParticipants([nora], remoteMedia, "me", "Me", OFF).find((tile) => tile.id === "nora")?.isReconnecting === true;
}

it("says a person is reconnecting when Sync lost them and nothing arrives from them", () => {
  expect(reconnecting([])).toBe(true);
  expect(reconnecting([remote("microphone", { readyState: "ended" }), remote("camera", { muted: true })])).toBe(true);
  expect(reconnecting([remote("microphone", {}, { participantId: "someone-else" })])).toBe(true);
});

it.each(["microphone", "camera"] as const)("does not say it while their %s still arrives", (source) => {
  expect(reconnecting([remote(source)])).toBe(false);
});

it("says it once their tracks go quiet, though the browser still calls them live", () => {
  expect(reconnecting([remote("microphone", {}, { quiet: true }), remote("camera", {}, { quiet: true })])).toBe(true);
  expect(reconnecting([remote("microphone"), remote("camera", {}, { quiet: true })])).toBe(false);
});

it("does not count a track they turned off as arriving", () => {
  expect(reconnecting([remote("microphone")], "disconnected", { microphone: "inactive" })).toBe(true);
});

it("never says it while Sync has them connected", () => {
  expect(reconnecting([], "connected")).toBe(false);
});
