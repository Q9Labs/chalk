// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionStatus, reconnectingCopy, type ConnectionStatusProps } from "./ConnectionStatus";
import { RECONNECT_NOTICE_MS } from "./use-connection-phase";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

function mount() {
  const frame = document.body.appendChild(document.createElement("div"));
  frame.className = "chalk-frame";
  frame.innerHTML = '<div data-part="dock-region"><button aria-label="Leave call">Leave</button></div>';
  const host = frame.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (props: ConnectionStatusProps) => act(() => root.render(<ConnectionStatus {...props} />));
  return { frame, host, show };
}

it.each(["reconnecting", "offline"] as const)("keeps the call sharp while %s: a pill that clicks pass through, no veil and no dialog", (phase) => {
  const { host, show } = mount();
  show({ phase, since: Date.now(), pending: "2 messages" });
  expect(host.querySelector("[data-part=connection-status]")).toBeNull();

  act(() => void vi.advanceTimersByTime(RECONNECT_NOTICE_MS + 10));
  const pill = host.querySelector("[data-part=connection-status]");
  expect(pill?.getAttribute("role")).toBe("status");
  expect(pill?.className).toBe("chalk-connection-pill");
  expect(pill?.textContent).toContain(phase === "offline" ? "You’re offline" : "Reconnecting…");
  expect(pill?.textContent).toContain("0:02");
  expect(pill?.textContent).toContain("2 messages queued");
  expect(host.querySelector(".chalk-connection-dim")).toBeNull();
  expect(host.querySelector("[role=alertdialog]")).toBeNull();
});

it("swaps the pill for the veil and the lost dialog, and Rejoin brings the pill back at once without the veil", () => {
  const { host, show } = mount();
  show({ phase: "reconnecting", since: Date.now() });
  act(() => void vi.advanceTimersByTime(RECONNECT_NOTICE_MS + 10));
  expect(host.querySelector(".chalk-connection-pill")).not.toBeNull();

  show({ phase: "failed", since: null, onRejoin: () => undefined });
  expect(host.querySelector(".chalk-connection-pill")).toBeNull();
  expect(host.querySelectorAll(".chalk-connection-dim")).toHaveLength(1);
  expect(host.querySelector(".chalk-connection-dim")?.hasAttribute("data-lifting")).toBe(false);
  expect(host.querySelectorAll("[role=alertdialog]")).toHaveLength(1);

  show({ phase: "reconnecting", since: Date.now() });
  expect(host.querySelector(".chalk-connection-dim")).toBeNull();
  expect(host.querySelector("[role=alertdialog]")).toBeNull();
  expect(host.querySelector("[role=status]")?.textContent).toContain("Reconnecting…");
});

it("lifts the veil when a lost call comes back", () => {
  const { host, show } = mount();
  show({ phase: "failed", since: null });
  show({ phase: "reconnected", since: null });
  expect(host.querySelector("[role=alertdialog]")).toBeNull();
  expect(host.querySelector(".chalk-connection-dim")?.hasAttribute("data-lifting")).toBe(true);
});

it("shows nothing on return from a pill, leaving the confirmation to the toast", () => {
  const { host, show } = mount();
  show({ phase: "reconnecting", since: Date.now() });
  act(() => void vi.advanceTimersByTime(RECONNECT_NOTICE_MS + 10));
  show({ phase: "reconnected", since: null });
  expect(host.querySelector("[data-part=connection-status]")).toBeNull();
  expect(host.querySelector(".chalk-connection-dim")).toBeNull();
});

it("mounts the lost content as a fresh alertdialog with a name and a description", () => {
  const { host, show } = mount();
  show({ phase: "reconnecting", since: Date.now() });
  act(() => void vi.advanceTimersByTime(RECONNECT_NOTICE_MS + 10));
  const waiting = host.querySelector("[role=status]");
  expect(waiting?.textContent).toContain("Reconnecting");
  expect(host.querySelector("[role=alertdialog]")).toBeNull();

  show({ phase: "failed", since: null, onRejoin: () => undefined });
  const dialog = host.querySelector("[role=alertdialog]");
  expect(dialog).not.toBeNull();
  expect(host.querySelector("[role=status]")).toBeNull();
  expect(waiting?.isConnected).toBe(false);
  expect(host.querySelector(`#${dialog?.getAttribute("aria-labelledby")}`)?.textContent).toBe("Connection lost");
  expect(host.querySelector(`#${dialog?.getAttribute("aria-describedby")}`)?.textContent).toContain("rejoin");
});

it("moves focus to the dock's Leave button when the lost card closes", () => {
  const { frame, host, show } = mount();
  show({ phase: "failed", since: null, onRejoin: () => undefined });
  const rejoin = host.querySelector<HTMLButtonElement>(".chalk-connection-rejoin");
  rejoin?.focus();
  expect(document.activeElement).toBe(rejoin);

  show({ phase: "reconnecting", since: Date.now() });
  expect(document.activeElement).toBe(frame.querySelector("[aria-label='Leave call']"));
});

it("moves focus to Leave when Rejoin was pressed without taking focus, as in Safari or on touch", () => {
  const { frame, host, show } = mount();
  show({ phase: "failed", since: null, onRejoin: () => undefined });
  const rejoin = host.querySelector<HTMLButtonElement>(".chalk-connection-rejoin");
  rejoin?.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: frame }));
  rejoin?.blur();
  expect(document.activeElement).toBe(document.body);
  rejoin?.dispatchEvent(new Event("pointerdown", { bubbles: true }));

  show({ phase: "reconnecting", since: Date.now() });
  expect(document.activeElement).toBe(frame.querySelector("[aria-label='Leave call']"));
});

it("leaves focus alone when the lost card closes and focus was never inside it", () => {
  const { frame, host, show } = mount();
  show({ phase: "failed", since: null });
  expect(document.activeElement).toBe(document.body);

  show({ phase: "reconnecting", since: Date.now() });
  expect(document.activeElement).toBe(document.body);
  expect(frame.querySelector("[aria-label='Leave call']")).not.toBe(document.activeElement);
  expect(host.querySelector(".chalk-connection-rejoin")).toBeNull();
});

it("keeps the pill to one line until there is chat queued or a long wait to explain", () => {
  expect(reconnectingCopy("reconnecting", 4, null)).toEqual({ title: "Reconnecting…", detail: null });
  expect(reconnectingCopy("reconnecting", 4, "1 message")).toEqual({ title: "Reconnecting…", detail: "1 message queued" });
  expect(reconnectingCopy("reconnecting", 20, null)).toEqual({ title: "Still reconnecting…", detail: "Check your Wi-Fi or mobile data" });
  expect(reconnectingCopy("offline", 3, "2 actions")).toEqual({ title: "You’re offline", detail: "2 actions queued · Check your Wi-Fi or mobile data" });
});
