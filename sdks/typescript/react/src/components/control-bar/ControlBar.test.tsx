// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SpaceClientError } from "@q9labsai/chalk-client";
import { ControlBarSurface } from "./ControlBar";
import { commandFailureMessage } from "./command-failure";

afterEach(() => document.body.replaceChildren());

it("keeps Record in the dock and shows it pressed while recording", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let toggles = 0;
  const onToggleRecording = () => void toggles++;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<ControlBarSurface buttons={["record"]} detectDevices={false} onToggleRecording={onToggleRecording} />));
  const dock = document.querySelector("[data-part=dock]");
  expect(dock?.querySelector("[aria-label='Record']")?.getAttribute("aria-pressed")).not.toBe("true");

  act(() => root.render(<ControlBarSurface buttons={["record"]} detectDevices={false} onToggleRecording={onToggleRecording} isRecording />));
  const stop = dock?.querySelector<HTMLButtonElement>("[aria-label='Stop recording']");
  expect(stop?.getAttribute("aria-pressed")).toBe("true");
  act(() => stop?.click());
  expect(toggles).toBe(1);
  act(() => root.unmount());
});

it("says the recording is starting, and takes no click, until it runs", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let toggles = 0;
  const onToggleRecording = () => void toggles++;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (state: { readonly isRecording?: boolean; readonly isRecordingPending?: boolean }) => act(() => root.render(<ControlBarSurface buttons={["record"]} detectDevices={false} onToggleRecording={onToggleRecording} {...state} />));
  render({});
  const control = document.querySelector<HTMLButtonElement>("[data-part=dock] [aria-label='Record']");
  control?.focus();
  render({ isRecordingPending: true });
  expect(control?.textContent).toBe("Starting recording…");
  expect(control?.getAttribute("aria-label")).toBe("Starting recording…");
  expect(control?.getAttribute("aria-disabled")).toBe("true");
  expect(control?.getAttribute("aria-pressed")).not.toBe("true");
  act(() => control?.click());
  expect(toggles).toBe(0);
  render({ isRecording: true });
  expect(control?.textContent).toBe("");
  expect(control?.getAttribute("aria-label")).toBe("Stop recording");
  expect(document.activeElement).toBe(control);
  act(() => root.unmount());
});
it("never shows a raw server reason as the notice", () => {
  const rejected = (message: string) => new SpaceClientError({ code: "command.rejected", recoverable: false, message });
  expect(commandFailureMessage(rejected("external_operation_failed"))).toBe("That didn’t work. Try again in a moment.");
  expect(commandFailureMessage(rejected("Recording is not allowed for this Participant"))).toBe("Recording is not allowed for this Participant");
});

it("lets a host leave or end the call for everyone from the Leave call menu", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const calls: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = () => root.render(<ControlBarSurface buttons={["leave"]} detectDevices={false} onLeft={() => void calls.push("leave")} onEndForEveryone={() => void calls.push("end")} />);
  const choose = async (name: string) => {
    await act(async () => document.querySelector<HTMLButtonElement>("[aria-label='Leave call']")?.click());
    const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((element) => element.textContent === name);
    expect(item, `${name} in the menu`).toBeDefined();
    await act(async () => item?.click());
  };
  act(render);
  await choose("Leave call");
  await choose("End call for everyone");
  expect(calls).toEqual(["leave", "end"]);
  act(() => root.unmount());
});

it("keeps Raise hand in the dock while the reactions button is disabled for a reconnecting call", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let raised = 0;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<ControlBarSurface buttons={["reactions", "handraise"]} detectDevices={false} onOpenReactions={() => {}} reactionsDisabled onToggleHandRaise={() => void raised++} />));
  const dock = document.querySelector("[data-part=dock]");
  expect(dock?.querySelector<HTMLButtonElement>("[data-reactions-trigger]")?.disabled).toBe(true);
  const hand = dock?.querySelector<HTMLButtonElement>("[aria-label='Raise hand']");
  expect(hand, "Raise hand in the dock").toBeTruthy();
  act(() => hand?.click());
  expect(raised).toBe(1);
  act(() => root.unmount());
});

it("offers the Board to someone who may present even when drawing is limited to hosts", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let opened = 0;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<ControlBarSurface buttons={["presenting"]} detectDevices={false} onToggleWhiteboard={() => void opened++} />));
  const board = document.querySelector<HTMLButtonElement>("[data-part=dock] [aria-label='Board']");
  expect(board, "Board in the dock").toBeTruthy();
  act(() => board?.click());
  expect(opened).toBe(1);
  act(() => root.unmount());
});
