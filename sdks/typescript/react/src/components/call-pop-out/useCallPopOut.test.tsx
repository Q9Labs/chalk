// @vitest-environment jsdom
import { FLOATING_PUBLICATION_ATTRIBUTE } from "@q9labsai/chalk-client";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { content, drawn, installPictureInPicture, opened, render, setVisibility, t, teacher, usePopOutHarness } from "./pop-out-harness";

usePopOutHarness();

describe("useCallPopOut", () => {
  it("offers nothing and registers nothing where the browser cannot float the call", () => {
    const handlers = new Map<string, unknown>();
    Object.defineProperty(navigator, "mediaSession", { value: { setActionHandler: (action: string, handler: unknown) => void handlers.set(action, handler) }, configurable: true });
    render(true);
    expect(t.popOut.supported).toBe(false);
    t.popOut.toggle();
    expect(t.popOut.open).toBe(false);
    expect(handlers.size).toBe(0);
  });

  it("pops out by itself when the person leaves the tab, shows the call, and tucks back in on return", async () => {
    const { pip, handlers } = installPictureInPicture();
    render(true);
    expect(t.popOut.supported).toBe(true);
    setVisibility("hidden");
    await act(async () => handlers.get("enterpictureinpicture")?.());
    expect(pip.opened).toBe(1);
    const body = await drawn(pip.window!);
    expect(body.querySelector(".chalk-po-tag")?.textContent).toBe("Ms Rahman");
    expect(body.querySelector(".chalk-po-tag [aria-label='Ms Rahman is muted']")).not.toBeNull();
    expect(body.querySelector("[aria-label='Unmute microphone']")).not.toBeNull();
    expect(t.popOut.open).toBe(true);
    act(() => setVisibility("visible"));
    expect(pip.window).toBeNull();
    expect(t.popOut.open).toBe(false);
  });

  it("names the camera it shows before its video arrives, so a hidden tab still pulls it", async () => {
    const { pip } = installPictureInPicture();
    // A camera turned on after the tab went to the background is published but not yet delivered.
    const speaker: Participant = { id: "s", displayName: "Nora", isVideoEnabled: false, videoPublicationId: "pub-nora", isSpeaking: true };
    render(true, { ...content, tiles: [content.tiles[0]!, speaker] });
    await act(async () => t.popOut.toggle());
    const body = await drawn(pip.window!);
    expect(body.querySelector("video")?.getAttribute(FLOATING_PUBLICATION_ATTRIBUTE)).toBe("pub-nora");
  });

  it("keeps a window the person opened when they come back to the tab", async () => {
    const { pip } = installPictureInPicture();
    render(true);
    await act(async () => t.popOut.toggle());
    setVisibility("hidden");
    act(() => setVisibility("visible"));
    expect(pip.window).not.toBeNull();
    await act(async () => t.popOut.toggle());
    expect(pip.window).toBeNull();
  });

  it("brings the person back to the call tab from the window", async () => {
    const { pip } = installPictureInPicture();
    let focused = false;
    vi.spyOn(window, "focus").mockImplementation(() => void (focused = true));
    render(true);
    await act(async () => t.popOut.toggle());
    await drawn(pip.window!);
    act(() => pip.window!.document.querySelector<HTMLButtonElement>("[aria-label='Back to call tab']")!.click());
    expect(focused).toBe(true);
    expect(pip.window).toBeNull();
  });

  it("never replaces another Chalk floating window, such as the shared-screen marks preview", async () => {
    const { pip, handlers } = installPictureInPicture();
    render(true);
    const marks = await pip.requestWindow();
    await act(async () => handlers.get("enterpictureinpicture")?.());
    expect(pip.opened).toBe(1);
    expect(pip.window).toBe(marks);
  });

  it("releases the browser's pop-out handler when the person turns it off or leaves, and closes the window on leave", async () => {
    const { pip, handlers } = installPictureInPicture();
    render(true);
    expect(handlers.get("enterpictureinpicture")).toBeTypeOf("function");
    act(() => t.popOut.setAuto(false));
    expect(handlers.get("enterpictureinpicture")).toBeNull();
    expect(localStorage.getItem("chalk_auto_pop_out")).toBe("off");
    act(() => t.popOut.setAuto(true));
    await act(async () => t.popOut.toggle());
    render(false);
    expect(handlers.get("enterpictureinpicture")).toBeNull();
    expect(pip.window).toBeNull();
  });

  it("does not throw where the browser rejects the pop-out action", () => {
    installPictureInPicture();
    Object.defineProperty(navigator, "mediaSession", {
      value: {
        setActionHandler: () => {
          throw new TypeError("not supported");
        },
      },
      configurable: true,
    });
    expect(() => render(true)).not.toThrow();
  });
});
