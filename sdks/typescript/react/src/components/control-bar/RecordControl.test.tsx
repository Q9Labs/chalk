// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Participant, SpaceSnapshot } from "@q9labsai/chalk-client";
import { afterEach, expect, it, vi } from "vitest";
import { SpaceClientContext } from "../../bindings/context";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { ControlBar } from "./ControlBar";

afterEach(() => document.body.replaceChildren());

const AUTOMATIC = "6f1c2f0e-3b7a-5c1d-9e42-0a1b2c3d4e5f";
const BY_A_HOST = "6f1c2f0e-3b7a-4c1d-9e42-0a1b2c3d4e5f";
const OFF = { microphone: "inactive", camera: "inactive", screenShare: "inactive" } as const;

function person(participantId: string, media: Participant["media"]): Participant {
  return { participantId, displayName: participantId, role: "guest", eligibleRoles: ["guest"], capabilities: [], handRaised: false, media, presence: { state: "connected", speaking: false, activeSpeaker: false } };
}

function startingCall(recordingId: string, media: Participant["media"]): SpaceSnapshot {
  const base = createSnapshot(["manageRecording"]);
  return { ...base, participants: { ...base.participants, roster: [person("teacher", OFF), person("student", media)] }, recording: { current: { recordingId, status: "starting", failureCode: null } } };
}

it("says an automatic recording starts with the first microphone, camera or screen until one is on", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const commands: string[] = [];
  const client = createPreviewClient(startingCall(AUTOMATIC, OFF), { onCommand: (command) => void commands.push(command.type) });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <SpaceClientContext.Provider value={client}>
        <ControlBar buttons={["record"]} />
      </SpaceClientContext.Provider>,
    ),
  );
  const shown = () => {
    const control = document.querySelector<HTMLButtonElement>(".chalk-shell-record button");
    return { name: control?.getAttribute("aria-label"), words: control?.textContent, disabled: control?.getAttribute("aria-disabled"), pulses: control?.closest("[data-pending]") !== null };
  };
  const waiting = { name: "Recording starts with the first microphone, camera or screen", words: "", disabled: "true", pulses: false };
  const starting = { name: "Starting recording…", words: "Starting recording…", disabled: "true", pulses: true };

  expect(shown()).toEqual(waiting);
  act(() => document.querySelector<HTMLButtonElement>(".chalk-shell-record button")?.click());
  expect(commands).toEqual([]);

  for (const source of ["microphone", "camera", "screenShare"] as const) {
    act(() => client.setSnapshot(startingCall(AUTOMATIC, { ...OFF, [source]: "active" })));
    expect(shown(), source).toEqual(starting);
    act(() => client.setSnapshot(startingCall(AUTOMATIC, OFF)));
    expect(shown()).toEqual(waiting);
  }

  // A recording a host starts by hand runs without waiting for media.
  act(() => client.setSnapshot(startingCall(BY_A_HOST, OFF)));
  expect(shown()).toEqual(starting);
  act(() => root.unmount());
});
