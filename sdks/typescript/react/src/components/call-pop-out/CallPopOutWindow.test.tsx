// @vitest-environment jsdom
import { DEFAULT_QUICK_REACTIONS } from "@q9labsai/chalk-ui/reactions";
import { act } from "react";
import { describe, expect, it } from "vitest";
import { call, click, content, opened, render, t, teacher, usePopOutHarness } from "./pop-out-harness";

usePopOutHarness();

describe("CallPopOutWindow", () => {
  it("draws the call tile's name tag, with no recording badge or separate muted pill", async () => {
    const { body } = await opened({ ...content, tiles: [content.tiles[0]!, { ...teacher, isMuted: false }] });
    expect(body.querySelector(".chalk-po-tag")?.textContent).toBe("Ms Rahman");
    expect(body.querySelector(".chalk-po-tag svg")).toBeNull();
    expect(body.textContent).not.toContain("Rec");
    expect(body.textContent).not.toContain("You’re muted");
    expect(body.querySelector("[role='status']")).toBeNull();
  });

  it("shows the person alone as the call tile does, with a quiet waiting caption instead of a boxed label", async () => {
    const { body } = await opened({ ...content, tiles: [content.tiles[0]!] });
    expect(body.querySelector(".chalk-po-tag")?.textContent).toBe("Hasan (You)");
    expect(body.querySelector(".chalk-po-tag [aria-label='You are muted']")).not.toBeNull();
    const waiting = body.querySelector(".chalk-po-tile .chalk-po-waiting");
    expect(waiting?.textContent).toBe("Waiting for others to join");
    expect(waiting?.getAttribute("role")).toBe("status");
  });

  it("draws the microphone and camera with the dock's glyph, slashed while off and tracing while they start", async () => {
    call({ microphone: "requesting", camera: "disabled" });
    const { body } = await opened(content);
    const microphone = body.querySelector("[aria-label='Cancel connecting microphone']")!;
    expect(microphone.getAttribute("aria-busy")).toBe("true");
    expect(microphone.hasAttribute("data-off")).toBe(false);
    expect(microphone.querySelector(".chalk-shell-media")?.getAttribute("data-busy")).toBe("true");
    expect(microphone.querySelector(".chalk-shell-media")?.getAttribute("data-slashed")).toBe("false");
    const camera = body.querySelector("[aria-label='Turn on camera']")!;
    expect(camera.querySelector(".chalk-shell-media")?.getAttribute("data-slashed")).toBe("true");
    expect(camera.querySelector(".chalk-shell-media")?.getAttribute("data-busy")).toBe("false");
    // The dock's own motion sheet travels with the window, so the slash draws and the outline traces here too.
    expect(body.querySelector("style")?.textContent).toContain("@keyframes chalk-shell-trace");
  });

  it("switches the microphone through the call's command runner, as the dock does", async () => {
    const { body } = await opened(content);
    await act(async () => click(body, "Unmute microphone"));
    expect(t.sent).toEqual([{ type: "setMicrophoneEnabled", enabled: true }]);
  });

  it("sends a reaction from the call's own tray and closes it", async () => {
    call({ capabilities: ["sendReaction", "raiseHand"] });
    const { body } = await opened(content);
    expect(body.querySelector(".chalk-shell-reactions")).toBeNull();
    click(body, "Reactions");
    expect(body.querySelector("[data-reactions-trigger]")?.getAttribute("aria-expanded")).toBe("true");
    // The dock tray's own quick reactions, from the one shared list, each with the dock's hover move.
    const emojis = [...body.querySelectorAll<HTMLButtonElement>(".chalk-shell-reactions .chalk-shell-emoji")];
    expect(emojis.map((button) => button.textContent)).toEqual([...DEFAULT_QUICK_REACTIONS]);
    expect(emojis.map((button) => button.dataset.move)).toEqual(["nod", "beat", "shake", "pop", "wiggle", "clap"]);
    // No hand to raise in this call, so the tray carries only the reactions, with no divider.
    expect(body.querySelector(".chalk-shell-raise, .chalk-shell-rule")).toBeNull();
    // The call's sheet travels with the window, so the tray is drawn exactly as the dock draws it.
    expect(body.querySelector("style")?.textContent).toContain("@keyframes chalk-shell-reactions-in");
    // Matched by label in code: the test DOM's selector engine does not take emoji in an attribute selector.
    act(() => emojis.find((button) => button.getAttribute("aria-label") === "React with 🎉")!.click());
    await act(async () => undefined);
    expect(t.sent).toEqual([{ type: "sendReaction", reaction: "🎉" }]);
    expect(body.querySelector(".chalk-shell-reactions")).toBeNull();
  });

  it("keeps focus where the keyboard moved it in the tray when the call updates", async () => {
    call({ capabilities: ["sendReaction"] });
    const { pip, body } = await opened(content);
    click(body, "Reactions");
    const emojis = [...body.querySelectorAll<HTMLButtonElement>(".chalk-shell-reactions button")];
    expect(pip.window!.document.activeElement).toBe(emojis[0]);
    act(() => void emojis[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(pip.window!.document.activeElement).toBe(emojis[1]);
    // Someone speaks or joins: the call re-renders the window while the tray is open.
    render(true, { ...content, tiles: [...content.tiles, { id: "n", displayName: "Nora" }] });
    expect(pip.window!.document.activeElement).toBe(emojis[1]);
  });

  it("leads the tray with the call's labelled raise-hand pill, and turns the trigger into the amber hand", async () => {
    call({ capabilities: ["sendReaction", "raiseHand"] });
    const { pip, body } = await opened({ ...content, handRaiseEnabled: true });
    click(body, "Reactions");
    const tray = body.querySelector(".chalk-shell-reactions")!;
    const [raise, rule] = [...tray.children];
    expect(raise?.className).toBe("chalk-shell-raise");
    expect(raise?.textContent).toBe("Raise hand");
    expect(rule?.getAttribute("role")).toBe("separator");
    expect(pip.window!.document.activeElement).toBe(raise);
    await act(async () => (raise as HTMLButtonElement).click());
    expect(t.sent).toEqual([{ type: "raiseHand" }]);
    const trigger = body.querySelector<HTMLButtonElement>("[data-reactions-trigger]")!;
    expect(trigger.getAttribute("aria-label")).toBe("Reactions, hand raised");
    expect(trigger.hasAttribute("data-hand-raised")).toBe(true);
    // Both glyphs are drawn, so the dock's sheet can morph the smile into the waving hand.
    expect([...trigger.querySelectorAll("svg")].map((glyph) => glyph.getAttribute("class"))).toEqual(["chalk-shell-reactions-smile", "chalk-shell-reactions-hand"]);
    click(body, "Reactions, hand raised");
    expect(body.querySelector(".chalk-shell-raise")?.textContent).toBe("Lower hand");
    expect(body.querySelector(".chalk-shell-raise")?.getAttribute("aria-pressed")).toBe("true");
    act(() => void body.querySelector(".chalk-shell-reactions button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(body.querySelector(".chalk-shell-reactions")).toBeNull();
    expect(pip.window!.document.activeElement).toBe(trigger);
  });

  it("closes the tray on a press elsewhere in the window, and moves along it with the arrow keys, Home and End", async () => {
    call({ capabilities: ["sendReaction", "raiseHand"] });
    const { pip, body } = await opened({ ...content, handRaiseEnabled: true });
    click(body, "Reactions");
    const buttons = [...body.querySelectorAll<HTMLButtonElement>(".chalk-shell-reactions button")];
    const key = (name: string) => act(() => void pip.window!.document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));
    key("End");
    expect(pip.window!.document.activeElement).toBe(buttons.at(-1));
    key("ArrowRight");
    expect(pip.window!.document.activeElement).toBe(buttons[0]);
    key("ArrowLeft");
    expect(pip.window!.document.activeElement).toBe(buttons.at(-1));
    key("Home");
    expect(pip.window!.document.activeElement).toBe(buttons[0]);
    act(() => void body.querySelector(".chalk-po-tile")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(body.querySelector(".chalk-shell-reactions")).toBeNull();
  });

  it("offers no reactions when this person cannot react, or the call has them off", async () => {
    const { body } = await opened(content);
    expect(body.querySelector("[data-reactions-trigger]")).toBeNull();
    call({ capabilities: ["sendReaction"] });
    render(true, { ...content, reactionsEnabled: false });
    expect(body.querySelector("[data-reactions-trigger]")).toBeNull();
  });

  it("shows the last minutes of a call over the window, and adds time from it for the host", async () => {
    let added = 0;
    const { body } = await opened({ ...content, timeLimit: { seconds: 298, action: { label: "Add 30 min", onClick: () => added++ } } });
    const limit = body.querySelector(".chalk-po-limit")!;
    expect(limit.textContent).toContain("4:58 left");
    expect(limit.hasAttribute("data-urgent")).toBe(false);
    act(() => limit.querySelector("button")!.click());
    expect(added).toBe(1);
    render(true, { ...content, timeLimit: { seconds: 42 } });
    expect(body.querySelector(".chalk-po-limit")?.hasAttribute("data-urgent")).toBe(true);
    expect(body.querySelector(".chalk-po-limit button")).toBeNull();
    render(true, content);
    expect(body.querySelector(".chalk-po-limit")).toBeNull();
  });
});
