// @vitest-environment jsdom
import { FLOATING_PUBLICATION_ATTRIBUTE } from "@q9labsai/chalk-client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { useCallPopOut, type CallPopOut, type CallPopOutContent } from "./useCallPopOut";

const teacher: Participant = { id: "t", displayName: "Ms Rahman", isMuted: true };
const content: CallPopOutContent = {
  tiles: [{ id: "me", displayName: "Hasan", isLocal: true }, teacher],
  pinnedId: null,
  isRecording: true,
  microphone: { on: false, onToggle: () => undefined },
  camera: { on: true, onToggle: () => undefined },
  avatar: (name) => ({ initials: name.slice(0, 1) }),
  onLeave: () => undefined,
};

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
function Harness({ live }: { readonly live: boolean }) {
  popOut = useCallPopOut({ live, colorScheme: "dark" });
  return <>{popOut.render(content)}</>;
}
const render = (live: boolean) => act(() => root.render(<Harness live={live} />));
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
    expect(body.textContent).toContain("Ms Rahman");
    expect(body.textContent).toContain("Rec");
    expect(body.textContent).toContain("You’re muted");
    expect(body.querySelector("[aria-label='Ms Rahman is muted']")).not.toBeNull();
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
    function Speaking() {
      popOut = useCallPopOut({ live: true, colorScheme: "dark" });
      return <>{popOut.render({ ...content, tiles: [content.tiles[0]!, speaker] })}</>;
    }
    act(() => root.render(<Speaking />));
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
});
