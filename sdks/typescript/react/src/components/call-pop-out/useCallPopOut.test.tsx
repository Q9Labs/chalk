// @vitest-environment jsdom
import { FLOATING_PUBLICATION_ATTRIBUTE, type Capability, type LocalMedia } from "@q9labsai/chalk-client";
import { DEFAULT_QUICK_REACTIONS } from "@q9labsai/chalk-ui/reactions";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceClientContext } from "../../bindings/context";
import { createPreviewClient, createSnapshot, type PreviewClient, type PreviewClientCommand } from "../../test-support/preview-client";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { useCallPopOut, type CallPopOut, type CallPopOutContent } from "./useCallPopOut";

const teacher: Participant = { id: "t", displayName: "Ms Rahman", isMuted: true };
const content: CallPopOutContent = {
  tiles: [{ id: "me", displayName: "Hasan", isLocal: true }, teacher],
  pinnedId: null,
  avatar: (name) => ({ initials: name.slice(0, 1) }),
  reactionsEnabled: true,
  handRaiseEnabled: false,
  runCommand: async (command) => void (await command()),
  onLeave: () => undefined,
};

// The call the window reads its devices and reactions from, and the commands it sent.
let client: PreviewClient;
let sent: PreviewClientCommand[];
function call({ microphone = "disabled", camera = "enabled", capabilities = [] }: { readonly microphone?: LocalMedia["state"]; readonly camera?: LocalMedia["state"]; readonly capabilities?: readonly Capability[] } = {}) {
  const base = createSnapshot(capabilities);
  client.setSnapshot({ ...base, media: { ...base.media, local: { ...base.media.local, microphone: { ...base.media.local.microphone, state: microphone }, camera: { ...base.media.local.camera, state: camera } } } });
}

/** Chrome's Document Picture-in-Picture, with each window an iframe so React can render into a real document. */
function installPictureInPicture() {
  const pip = Object.assign(new EventTarget(), {
    window: null as Window | null,
    opened: 0,
    requestWindow: async () => {
      pip.opened++;
      const frame = document.createElement("iframe");
      document.body.append(frame);
      const view = frame.contentWindow!;
      Object.defineProperty(view, "close", {
        value: () => {
          if (pip.window !== view) return;
          pip.window = null;
          view.dispatchEvent(new Event("pagehide"));
        },
      });
      pip.window = view;
      return view;
    },
  });
  vi.stubGlobal("documentPictureInPicture", pip);
  const handlers = new Map<string, (() => void) | null>();
  const setActionHandler = (action: string, handler: (() => void) | null) => void handlers.set(action, handler);
  Object.defineProperty(navigator, "mediaSession", { value: { setActionHandler }, configurable: true });
  return { pip, handlers };
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

let root: Root;
let popOut: CallPopOut;
function Harness({ live, shown = content }: { readonly live: boolean; readonly shown?: CallPopOutContent }) {
  popOut = useCallPopOut({ live, colorScheme: "dark" });
  return <>{popOut.render(shown)}</>;
}
const render = (live: boolean, shown?: CallPopOutContent) =>
  act(() =>
    root.render(
      <SpaceClientContext.Provider value={client}>
        <Harness live={live} shown={shown} />
      </SpaceClientContext.Provider>,
    ),
  );
// Opens the window from the header, as a person would, and returns its drawn body.
async function opened(shown: CallPopOutContent) {
  const { pip } = installPictureInPicture();
  render(true, shown);
  await act(async () => popOut.toggle());
  return { pip, body: await drawn(pip.window!) };
}
const click = (body: HTMLElement, label: string) => act(() => body.querySelector<HTMLButtonElement>(`[aria-label='${label}']`)!.click());
// The window's content is code-split; wait for it to load and draw.
async function drawn(view: Window) {
  for (let attempt = 0; attempt < 100 && !view.document.querySelector(".chalk-po"); attempt++) await act(() => vi.dynamicImportSettled());
  return view.document.body;
}

// The first import of the window's code pays the test transform; warm it so each test waits only for React.
beforeAll(async () => void (await import("./CallPopOutWindow")), 20_000);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  sent = [];
  client = createPreviewClient(createSnapshot(), { onCommand: (command) => void sent.push(command) });
  call();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaSession");
  setVisibility("visible");
});

describe("useCallPopOut", () => {
  it("offers nothing and registers nothing where the browser cannot float the call", () => {
    const handlers = new Map<string, unknown>();
    Object.defineProperty(navigator, "mediaSession", { value: { setActionHandler: (action: string, handler: unknown) => void handlers.set(action, handler) }, configurable: true });
    render(true);
    expect(popOut.supported).toBe(false);
    popOut.toggle();
    expect(popOut.open).toBe(false);
    expect(handlers.size).toBe(0);
  });

  it("pops out by itself when the person leaves the tab, shows the call, and tucks back in on return", async () => {
    const { pip, handlers } = installPictureInPicture();
    render(true);
    expect(popOut.supported).toBe(true);
    setVisibility("hidden");
    await act(async () => handlers.get("enterpictureinpicture")?.());
    expect(pip.opened).toBe(1);
    const body = await drawn(pip.window!);
    expect(body.querySelector(".chalk-po-tag")?.textContent).toBe("Ms Rahman");
    expect(body.querySelector(".chalk-po-tag [aria-label='Ms Rahman is muted']")).not.toBeNull();
    expect(body.querySelector("[aria-label='Unmute microphone']")).not.toBeNull();
    expect(popOut.open).toBe(true);
    act(() => setVisibility("visible"));
    expect(pip.window).toBeNull();
    expect(popOut.open).toBe(false);
  });

  it("names the camera it shows before its video arrives, so a hidden tab still pulls it", async () => {
    const { pip } = installPictureInPicture();
    // A camera turned on after the tab went to the background is published but not yet delivered.
    const speaker: Participant = { id: "s", displayName: "Nora", isVideoEnabled: false, videoPublicationId: "pub-nora", isSpeaking: true };
    render(true, { ...content, tiles: [content.tiles[0]!, speaker] });
    await act(async () => popOut.toggle());
    const body = await drawn(pip.window!);
    expect(body.querySelector("video")?.getAttribute(FLOATING_PUBLICATION_ATTRIBUTE)).toBe("pub-nora");
  });

  it("keeps a window the person opened when they come back to the tab", async () => {
    const { pip } = installPictureInPicture();
    render(true);
    await act(async () => popOut.toggle());
    setVisibility("hidden");
    act(() => setVisibility("visible"));
    expect(pip.window).not.toBeNull();
    await act(async () => popOut.toggle());
    expect(pip.window).toBeNull();
  });

  it("brings the person back to the call tab from the window", async () => {
    const { pip } = installPictureInPicture();
    let focused = false;
    vi.spyOn(window, "focus").mockImplementation(() => void (focused = true));
    render(true);
    await act(async () => popOut.toggle());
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
    act(() => popOut.setAuto(false));
    expect(handlers.get("enterpictureinpicture")).toBeNull();
    expect(localStorage.getItem("chalk_auto_pop_out")).toBe("off");
    act(() => popOut.setAuto(true));
    await act(async () => popOut.toggle());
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
    const waiting = body.querySelector(".chalk-po-stage .chalk-po-waiting");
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
    expect(sent).toEqual([{ type: "setMicrophoneEnabled", enabled: true }]);
  });

  it("sends a reaction from the window and closes the tray", async () => {
    call({ capabilities: ["sendReaction", "raiseHand"] });
    const { body } = await opened(content);
    expect(body.querySelector(".chalk-po-tray")).toBeNull();
    click(body, "Reactions");
    expect(body.querySelector("[data-reactions-trigger]")?.getAttribute("aria-expanded")).toBe("true");
    // The dock tray's own quick reactions, from the one shared list.
    expect([...body.querySelectorAll(".chalk-po-tray button")].map((button) => button.textContent)).toEqual([...DEFAULT_QUICK_REACTIONS]);
    // No hand to raise in this call, so the tray carries only the reactions.
    expect(body.querySelector("[aria-label='Raise hand']")).toBeNull();
    // Matched by label in code: the test DOM's selector engine does not take emoji in an attribute selector.
    act(() => [...body.querySelectorAll<HTMLButtonElement>(".chalk-po-tray button")].find((button) => button.getAttribute("aria-label") === "React 🎉")!.click());
    await act(async () => undefined);
    expect(sent).toEqual([{ type: "sendReaction", reaction: "🎉" }]);
    expect(body.querySelector(".chalk-po-tray")).toBeNull();
  });

  it("keeps focus where the keyboard moved it in the tray when the call updates", async () => {
    call({ capabilities: ["sendReaction"] });
    const { pip, body } = await opened(content);
    click(body, "Reactions");
    const emojis = [...body.querySelectorAll<HTMLButtonElement>(".chalk-po-tray button")];
    expect(pip.window!.document.activeElement).toBe(emojis[0]);
    act(() => void emojis[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(pip.window!.document.activeElement).toBe(emojis[1]);
    // Someone speaks or joins: the call re-renders the window while the tray is open.
    render(true, { ...content, tiles: [...content.tiles, { id: "n", displayName: "Nora" }] });
    expect(pip.window!.document.activeElement).toBe(emojis[1]);
  });

  it("raises a hand from the tray and shows it on the trigger; Escape closes the tray", async () => {
    call({ capabilities: ["sendReaction", "raiseHand"] });
    const { body } = await opened({ ...content, handRaiseEnabled: true });
    click(body, "Reactions");
    await act(async () => click(body, "Raise hand"));
    expect(sent).toEqual([{ type: "raiseHand" }]);
    expect(body.querySelector("[aria-label='Reactions, hand raised']")?.hasAttribute("data-hand-raised")).toBe(true);
    click(body, "Reactions, hand raised");
    expect(body.querySelector(".chalk-po-tray")).not.toBeNull();
    act(() => void body.querySelector(".chalk-po-tray button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(body.querySelector(".chalk-po-tray")).toBeNull();
  });

  it("offers no reactions when this person cannot react, or the call has them off", async () => {
    const { body } = await opened(content);
    expect(body.querySelector("[data-reactions-trigger]")).toBeNull();
    call({ capabilities: ["sendReaction"] });
    render(true, { ...content, reactionsEnabled: false });
    expect(body.querySelector("[data-reactions-trigger]")).toBeNull();
  });
});
