// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { takeTileRenders } from "../../test-support/tile-renders";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SpaceSnapshot } from "@q9labsai/chalk-client";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { Chalk } from "../chalk/Chalk";

type Person = SpaceSnapshot["participants"]["roster"][number];
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Node 25 and later define their own localStorage, which hides jsdom's.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const person = (id: string): Person => ({
  participantId: id,
  displayName: id,
  role: "guest",
  eligibleRoles: [],
  capabilities: [],
  handRaised: false,
  media: { microphone: "active", camera: "inactive", screenShare: "inactive" },
  presence: { state: "connected", speaking: false, activeSpeaker: false },
  focus: { appState: "active" },
});

/** The live client builds every person again on every update, whoever changed, so this call does too. */
const rebuilt = (roster: readonly Person[]) => roster.map((one) => ({ ...one, media: { ...one.media }, presence: { ...one.presence }, focus: { ...one.focus } }));

function startCall(names: readonly string[] = ["me", "ada", "lin", "sam"]) {
  const base = createSnapshot();
  const client = createPreviewClient({
    ...base,
    connection: { ...base.connection, status: "live", episode: { id: "episode", startedAt: new Date().toISOString(), deadline: null } },
    self: { ...base.self, participantId: "me", displayName: "me" },
    participants: { ...base.participants, roster: names.map(person) },
  });
  act(() => root.render(<Chalk client={client} spaceName="Algebra" layout="grid" />));
  takeTileRenders();
  const update = (change: (snapshot: SpaceSnapshot) => SpaceSnapshot) =>
    act(() =>
      client.updateSnapshot((current) => {
        const next = change(current);
        return { ...next, participants: { ...next.participants, roster: rebuilt(next.participants.roster) } };
      }),
    );
  return {
    update,
    change: (id: string, fields: (one: Person) => Partial<Person>) =>
      update((current) => ({ ...current, participants: { ...current.participants, roster: current.participants.roster.map((one) => (one.participantId === id ? { ...one, ...fields(one) } : one)) } })),
  };
}

const tile = (id: string) => document.querySelector<HTMLElement>(`[data-stage-item="${id}"]`)!;
/** The people whose tiles rendered since the last look, each named once. */
const rendered = () => [...new Set(takeTileRenders())].sort();

it("renders only the tile of the person who muted, spoke, lost signal or stepped away, and shows it at once", () => {
  const call = startCall();
  call.change("ada", (one) => ({ media: { ...one.media, microphone: "inactive" } }));
  expect(tile("ada").querySelector("[aria-label='Muted']")).not.toBeNull();
  expect(rendered()).toEqual(["ada"]);

  call.change("lin", (one) => ({ presence: { ...one.presence, connectionQuality: "poor" } }));
  expect(tile("lin").querySelector("[data-part='tile-signal']")).not.toBeNull();
  expect(rendered()).toEqual(["lin"]);

  call.change("lin", (one) => ({ presence: { ...one.presence, speaking: true, activeSpeaker: true } }));
  expect(rendered()).toEqual(["lin"]);

  call.change("sam", () => ({ focus: { steppedAway: "break" } }));
  expect(tile("sam").querySelector("[data-part='tile-focus']")).not.toBeNull();
  expect(rendered()).toEqual(["sam"]);
});

it("renders nobody's tile when the client reports the same people again", () => {
  const call = startCall();
  call.update((current) => current);
  expect(rendered()).toEqual([]);
});

it("numbers raised hands on the tiles they belong to, and renumbers them when one goes down", () => {
  const call = startCall();
  const hand = (id: string) => tile(id).querySelector("[aria-label^='Hand raised']")?.getAttribute("aria-label");
  call.change("ada", () => ({ handRaised: true }));
  expect(hand("ada")).toBe("Hand raised");
  expect(rendered()).toEqual(["ada"]);

  call.change("lin", () => ({ handRaised: true }));
  expect([hand("ada"), hand("lin")]).toEqual(["Hand raised, number 1", "Hand raised, number 2"]);
  expect(rendered()).toEqual(["ada", "lin"]);

  // Two hands are up, and someone else muting still renders only their own tile.
  call.change("sam", (one) => ({ media: { ...one.media, microphone: "inactive" } }));
  expect(rendered()).toEqual(["sam"]);

  call.change("ada", () => ({ handRaised: false }));
  expect([hand("ada"), hand("lin")]).toEqual([undefined, "Hand raised"]);
});

it("attaches a camera that turns on to that person's tile alone", () => {
  const call = startCall();
  const track = Object.assign(new EventTarget(), { id: "ada-camera", kind: "video", readyState: "live", muted: false, enabled: true, getSettings: () => ({}) }) as unknown as MediaStreamTrack;
  vi.stubGlobal(
    "MediaStream",
    class {
      constructor(readonly tracks: MediaStreamTrack[]) {}
      getVideoTracks = () => this.tracks;
      getTracks = () => this.tracks;
      removeTrack = () => undefined;
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  call.update((current) => ({
    ...current,
    media: { ...current.media, remote: [{ participantId: "ada", source: "camera", publicationId: "ada-camera", track }] },
    participants: { ...current.participants, roster: current.participants.roster.map((one) => (one.participantId === "ada" ? { ...one, media: { ...one.media, camera: "active" } } : one)) },
  }));
  expect((tile("ada").querySelector("video")!.srcObject as MediaStream).getVideoTracks()).toEqual([track]);
  expect(rendered()).toEqual(["ada"]);
});

it("pins and unpins the person clicked, long after their tile last rendered", () => {
  const call = startCall();
  const click = (id: string) => act(() => tile(id).querySelector<HTMLElement>("button[aria-pressed]")!.click());
  call.change("sam", (one) => ({ media: { ...one.media, microphone: "inactive" } }));
  click("ada");
  expect(tile("ada").dataset.pinned).toBe("true");
  // Ada's own tile was not touched by what follows, so its click must read the pin as it is now.
  call.change("lin", (one) => ({ media: { ...one.media, microphone: "inactive" } }));
  click("lin");
  expect([tile("ada").dataset.pinned, tile("lin").dataset.pinned]).toEqual([undefined, "true"]);
  click("ada");
  click("ada");
  expect(tile("ada").dataset.pinned).toBeUndefined();
});

it("adds and removes a tile without rendering the people who stay", () => {
  const call = startCall();
  call.update((current) => ({ ...current, participants: { ...current.participants, roster: [...current.participants.roster, person("zoe")] } }));
  expect(tile("zoe")).not.toBeNull();
  expect(rendered()).toEqual(["zoe"]);
  call.update((current) => ({ ...current, participants: { ...current.participants, roster: current.participants.roster.filter((one) => one.participantId !== "zoe") } }));
  expect(rendered().filter((id) => id !== "zoe")).toEqual([]);
});
