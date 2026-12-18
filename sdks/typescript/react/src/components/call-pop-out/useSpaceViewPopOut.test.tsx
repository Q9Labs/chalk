// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpaceClientContext } from "../../bindings/context";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { useSpaceViewPopOut } from "./useSpaceViewPopOut";

let root: Root;
let header: ReturnType<typeof useSpaceViewPopOut>["header"];
// The call client's switch, recorded: whether the muted microphone is kept open now, and every value it was set to.
let keeping: boolean | undefined;
const asked: boolean[] = [];
const holdMicrophone = (hold: boolean) => {
  keeping = hold;
  asked.push(hold);
};
const base = createPreviewClient(createSnapshot([]));
const client = { ...base, media: { ...base.media, holdMicrophone } };

function Probe({ live }: { readonly live: boolean }) {
  header = useSpaceViewPopOut({ live, colorScheme: "dark", tiles: [], pinnedId: null, generatedAvatars: false, runCommand: async () => undefined }).header;
  return null;
}
const render = (live: boolean) =>
  act(() =>
    root.render(
      <SpaceClientContext.Provider value={client}>
        <Probe live={live} />
      </SpaceClientContext.Provider>,
    ),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Node 25 and later define their own localStorage, which hides jsdom's.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  keeping = undefined;
  asked.length = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaSession");
});

const floats = () => vi.stubGlobal("documentPictureInPicture", { window: null, requestWindow: async () => window, addEventListener: () => undefined, removeEventListener: () => undefined });
/** The browser's media session: Chrome accepts the automatic pop-out action, a browser without it throws. */
const mediaSession = (accepts: boolean) =>
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      setActionHandler: () => {
        if (!accepts) throw new TypeError("enterpictureinpicture is not a valid MediaSessionAction");
      },
    },
  });

it("keeps the muted microphone open only while automatic pop-out can fire in a live call", () => {
  floats();
  mediaSession(true);
  render(false);
  expect(keeping).toBeUndefined();

  render(true);
  expect(keeping).toBe(true);

  act(() => header?.onAutoChange(false));
  expect(keeping).toBe(false);
  act(() => header?.onAutoChange(true));
  expect(keeping).toBe(true);

  render(false);
  expect(keeping).toBe(false);
  render(true);
  expect(keeping).toBe(true);

  act(() => root.unmount());
  expect(keeping).toBe(false);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

it("never keeps the microphone open where the browser cannot float the call", () => {
  mediaSession(true);
  render(true);
  expect(asked).toEqual([]);
});

// A browser can float the call from the button yet refuse the automatic action, so keeping the mic open would buy nothing.
it.each([
  ["rejects the automatic pop-out action", () => mediaSession(false)],
  ["has no media session", () => undefined],
])("never keeps the microphone open where the browser %s", (_, session) => {
  floats();
  session();
  render(true);
  expect(keeping).not.toBe(true);
  act(() => header?.onAutoChange(false));
  act(() => header?.onAutoChange(true));
  expect(keeping).not.toBe(true);
});
