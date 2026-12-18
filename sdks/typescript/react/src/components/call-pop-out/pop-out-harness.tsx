/// <reference types="vitest/jsdom" />
/** The floating call window under test: a preview call, a fake Document Picture-in-Picture and the header hook that opens it. */
import { setDeviceCapability, type Capability, type LocalMedia } from "@q9labsai/chalk-client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { SpaceClientContext } from "../../bindings/context";
import { createPreviewClient, createSnapshot, type PreviewClient, type PreviewClientCommand } from "../../test-support/preview-client";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { useCallPopOut, type CallPopOut, type CallPopOutContent } from "./useCallPopOut";

export const teacher: Participant = { id: "t", displayName: "Ms Rahman", isMuted: true };
export const content: CallPopOutContent = {
  tiles: [{ id: "me", displayName: "Hasan", isLocal: true }, teacher],
  pinnedId: null,
  avatar: (name) => ({ initials: name.slice(0, 1) }),
  reactionsEnabled: true,
  handRaiseEnabled: false,
  runCommand: async (command) => void (await command()),
  onLeave: () => undefined,
};

// The call the window reads its devices and reactions from, the commands it sent, and the header's pop-out.
export const t = { client: undefined as unknown as PreviewClient, sent: [] as PreviewClientCommand[], popOut: undefined as unknown as CallPopOut };
export function call({ microphone = "disabled", camera = "enabled", capabilities = [] }: { readonly microphone?: LocalMedia["state"]; readonly camera?: LocalMedia["state"]; readonly capabilities?: readonly Capability[] } = {}) {
  const base = createSnapshot(capabilities);
  t.client.setSnapshot({ ...base, media: { ...base.media, local: { ...base.media.local, microphone: { ...base.media.local.microphone, state: microphone }, camera: { ...base.media.local.camera, state: camera } } } });
}

/** Chrome's Document Picture-in-Picture, with each window an iframe so React can render into a real document. */
export function installPictureInPicture() {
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

export function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

let root: Root;
function Harness({ live, shown = content }: { readonly live: boolean; readonly shown?: CallPopOutContent }) {
  t.popOut = useCallPopOut({ live, colorScheme: "dark" });
  return <>{t.popOut.render(shown)}</>;
}
export const render = (live: boolean, shown?: CallPopOutContent) =>
  act(() =>
    root.render(
      <SpaceClientContext.Provider value={t.client}>
        <Harness live={live} shown={shown} />
      </SpaceClientContext.Provider>,
    ),
  );
// Opens the window from the header, as a person would, and returns its drawn body.
export async function opened(shown: CallPopOutContent) {
  const { pip } = installPictureInPicture();
  render(true, shown);
  await act(async () => t.popOut.toggle());
  return { pip, body: await drawn(pip.window!) };
}
export const click = (body: HTMLElement, label: string) => act(() => body.querySelector<HTMLButtonElement>(`[aria-label='${label}']`)!.click());
// The window's content is code-split; wait for it to load and draw.
export async function drawn(view: Window) {
  for (let attempt = 0; attempt < 100 && !view.document.querySelector(".chalk-po"); attempt++) await act(() => vi.dynamicImportSettled());
  return view.document.body;
}

/** Registers the suite's setup: a fresh preview call and root for each test, and everything stubbed put back after. */
export function usePopOutHarness(): void {
  // The first import of the window's code pays the test transform; warm it so each test waits only for React.
  beforeAll(async () => void (await import("./CallPopOutWindow")), 20_000);
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Node 25 and later define their own localStorage, which hides jsdom's.
    vi.stubGlobal("localStorage", jsdom.window.localStorage);
    localStorage.clear();
    t.sent = [];
    t.client = createPreviewClient(createSnapshot(), { onCommand: (command) => void t.sent.push(command) });
    call();
    root = createRoot(document.body.appendChild(document.createElement("div")));
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "mediaSession");
    setVisibility("visible");
    setDeviceCapability(undefined);
  });
}

export const person = (id: string, extra: Partial<Participant> = {}): Participant => ({ id, displayName: id, videoPublicationId: `camera-${id}`, ...extra });
export const withPeople = (...people: Participant[]): CallPopOutContent => ({ ...content, tiles: [content.tiles[0]!, ...people] });
export const names = (body: HTMLElement) => [...body.querySelectorAll(".chalk-po-tile .chalk-po-tag > span")].map((tag) => tag.textContent);
