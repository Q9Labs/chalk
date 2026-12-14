// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceAccessCard, type DeviceAccessControl } from "./DeviceAccessCard";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function Card({ anchor, stays }: { readonly anchor: HTMLElement; readonly stays: boolean }) {
  const [open, setOpen] = useState(true);
  const control: DeviceAccessControl = { reason: { kind: "blocked-browser", browser: "chrome", platform: "windows" }, label: "Microphone is blocked", open, stays, onOpenChange: setOpen, onRetry: () => undefined, stillBlocked: false };
  return <DeviceAccessCard device="microphone" anchor={anchor} control={control} />;
}

/** A desktop call with a chat box that has focus, and the card opening above the microphone button. */
async function renderCard(stays: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const call = document.body.appendChild(document.createElement("div"));
  call.dataset.chalk = "";
  call.innerHTML = `<input aria-label="Message everyone" /><div data-part="mic-split"></div><div data-part="card"></div>`;
  const chat = call.querySelector("input");
  const anchor = call.querySelector<HTMLElement>("[data-part='mic-split']");
  const mount = call.querySelector<HTMLElement>("[data-part='card']");
  if (!chat || !anchor || !mount) throw new Error("fixture missing");
  chat.focus();
  const root = createRoot(mount);
  await act(async () => root.render(<Card anchor={anchor} stays={stays} />));
  const card = () => document.querySelector("[data-part=device-access-card]");
  const pressOutsideAndEscape = async () => {
    await act(async () => {
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) chat.dispatchEvent(new MouseEvent(type, { bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  };
  return { chat, card, pressOutsideAndEscape, unmount: () => act(() => root.unmount()) };
}

it("keeps a blocked microphone's card up without taking focus from the chat box, through clicks elsewhere and Escape", async () => {
  const { chat, card, pressOutsideAndEscape, unmount } = await renderCard(true);
  expect(card()).not.toBeNull();
  expect(document.activeElement).toBe(chat);
  expect(card()?.querySelector("[aria-label='Close']")).toBeNull();
  await pressOutsideAndEscape();
  expect(card()).not.toBeNull();
  expect(document.activeElement).toBe(chat);
  unmount();
});

it("still closes a card that does not stay on a click elsewhere or Escape", async () => {
  const { card, pressOutsideAndEscape, unmount } = await renderCard(false);
  expect(card()?.querySelector("[aria-label='Close']")).not.toBeNull();
  await pressOutsideAndEscape();
  await vi.waitFor(() => expect(card()).toBeNull());
  unmount();
});
