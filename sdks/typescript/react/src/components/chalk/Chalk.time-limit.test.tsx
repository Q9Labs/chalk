// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { Chalk } from "./Chalk";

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

function callEndingIn(seconds: number, action?: { readonly label: string; readonly onClick: () => void; readonly addsTime?: boolean }) {
  const base = createSnapshot();
  const client = createPreviewClient({
    ...base,
    connection: { ...base.connection, status: "live", episode: { id: "episode", startedAt: new Date(Date.now() - 3_000_000).toISOString(), deadline: new Date(Date.now() + seconds * 1000).toISOString() } },
  });
  act(() => root.render(<Chalk client={client} spaceName="Algebra" timeLimit={{ message: action ? "Need more time?" : "The host can extend this call.", action }} />));
}

const bar = () => document.querySelector("[data-part='time-limit-bar']");
const chip = () => document.querySelector<HTMLButtonElement>("[data-part='time-limit-chip']");

describe("the last five minutes of a call", () => {
  it("shows the host a bar that adds time, and closing it leaves a chip by the timer that still does", () => {
    let added = 0;
    callEndingIn(290, { label: "Add 30 min", onClick: () => added++, addsTime: true });
    expect(bar()?.textContent).toContain("Call ends in");
    expect(bar()?.textContent).toContain("Need more time?");
    expect(chip()).toBeNull();
    act(() => bar()!.querySelector<HTMLButtonElement>(".chalk-time-bar-action")!.click());
    expect(added).toBe(1);

    act(() => bar()!.querySelector<HTMLButtonElement>("[aria-label='Dismiss']")!.click());
    expect(bar()).toBeNull();
    expect(chip()?.getAttribute("aria-label")).toMatch(/^Add 30 min\. Call ends in 4:\d\d\.$/);
    // A first tap only opens the chip, so a stray touch never adds time; the next one does. A tap focuses the button first.
    act(() => chip()!.focus());
    expect(added).toBe(1);
    act(() => chip()!.click());
    expect(chip()?.hasAttribute("data-open")).toBe(true);
    expect(added).toBe(1);
    act(() => chip()!.click());
    expect(added).toBe(2);
  });

  it("keeps a chip open under a still mouse, so one click after a long hover adds time", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let added = 0;
    callEndingIn(290, { label: "Add 30 min", onClick: () => added++, addsTime: true });
    act(() => bar()!.querySelector<HTMLButtonElement>("[aria-label='Dismiss']")!.click());
    act(() => void chip()!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    expect(chip()?.hasAttribute("data-open")).toBe(true);
    act(() => void vi.advanceTimersByTime(6_000));
    expect(chip()?.hasAttribute("data-open")).toBe(true);
    act(() => chip()!.click());
    expect(added).toBe(1);
    vi.useRealTimers();
  });

  it("shows a guest the bar without a button, and closing it leaves nothing behind", () => {
    callEndingIn(290);
    expect(bar()?.textContent).toContain("The host can extend this call.");
    expect(bar()?.querySelector(".chalk-time-bar-action")).toBeNull();
    act(() => bar()!.querySelector<HTMLButtonElement>("[aria-label='Dismiss']")!.click());
    expect(bar()).toBeNull();
    expect(chip()).toBeNull();
  });

  it("turns the bar urgent in the last minute", () => {
    callEndingIn(45, { label: "Add 30 min", onClick: () => undefined });
    expect(bar()?.getAttribute("data-urgent")).toBe("true");
    // The count ticks every second, so a screen reader hears one line, not each second.
    expect(bar()?.hasAttribute("role")).toBe(false);
    expect(bar()?.querySelector("[role='alert']")?.textContent).toBe("Less than a minute left in this call.");
  });

  it("keeps a button that does not add time, such as signing up, on the bar alone", () => {
    callEndingIn(290, { label: "Sign up free", onClick: () => undefined });
    expect(bar()?.querySelector("[role='status']")?.textContent).toBe("Less than 5 minutes left in this call.");
    expect(bar()?.querySelector(".chalk-time-bar-action")?.textContent).toBe("Sign up free");
    act(() => bar()!.querySelector<HTMLButtonElement>("[aria-label='Dismiss']")!.click());
    expect(chip()).toBeNull();
  });

  it("keeps ten minutes out to the notice, without the bar", () => {
    callEndingIn(590, { label: "Add 30 min", onClick: () => undefined });
    expect(bar()).toBeNull();
    expect(chip()).toBeNull();
    expect(document.body.textContent).toContain("10 minutes left.");
  });
});
