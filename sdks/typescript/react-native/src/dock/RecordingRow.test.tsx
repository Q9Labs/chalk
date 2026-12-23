import type { SpaceClient, SpaceSnapshot } from "@q9labsai/chalk-client";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";

const { play } = vi.hoisted(() => ({ play: vi.fn() }));

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const host = (tag: string) =>
    function Host({ children, ...props }: { readonly children?: ReactNode; readonly [key: string]: unknown }) {
      return createElement(tag, props, children);
    };
  return {
    AccessibilityInfo: { announceForAccessibilityWithOptions: () => undefined },
    Linking: { openSettings: () => Promise.resolve() },
    Platform: { OS: "ios", select: (choices: { readonly ios?: unknown }) => choices.ios },
    Pressable: host("Pressable"),
    StyleSheet: { create: <Styles,>(styles: Styles) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Text: host("Text"),
    View: host("View"),
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView" },
  Easing: { bezier: () => () => 0, inOut: () => 0, out: () => 0 },
  ReduceMotion: { System: "system" },
  useReducedMotion: () => true,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 390, height: 844 }),
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("react-native-svg", () => ({ default: "Svg", Circle: "Circle", G: "G", Path: "Path", Rect: "Rect", Text: "SvgText" }));
vi.mock("expo-audio", () => ({ createAudioPlayer: () => ({ play, seekTo: async () => undefined, remove: () => undefined }) }));

import { ChalkProvider } from "../context/space-client-context";
import { DeviceLayoutProvider } from "../frame/device-layout";
import { PortalProvider } from "../frame/portal";
import { PreferencesProvider } from "../frame/preferences";
import { ToastProvider, ToastStack } from "../primitives/toast/ToastStack";
import { useCallEventToasts } from "../toasts/CallEventToasts";
import { RecordingRow } from "./RecordingRow";

type Status = NonNullable<SpaceSnapshot["recording"]["current"]>["status"];
type CallEventHandler = (payload: { readonly event: { readonly kind: string } }) => void;

/** A host's call. `move` is the server changing the recording, with the call event the client derives from it. */
function hostCall() {
  let snapshot = { self: { can: () => true }, connection: { status: "live" }, reactions: { active: [] }, recording: { current: null } } as unknown as SpaceSnapshot;
  const listeners = new Set<() => void>();
  const callEvents = new Set<CallEventHandler>();
  const set = (status: Status) => {
    snapshot = { ...snapshot, recording: { ...snapshot.recording, current: { recordingId: "rec-1", status, failureCode: null } } };
    for (const listener of listeners) listener();
  };
  const move = (status: Status) =>
    act(async () => {
      set(status);
      if (status === "recording") for (const handler of callEvents) handler({ event: { kind: "recordingStarted" } });
    });
  const start = vi.fn(async () => set("starting"));
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    on: (name: string, handler: CallEventHandler) => {
      if (name === "callEvent") callEvents.add(handler);
      return () => callEvents.delete(handler);
    },
    recording: { start, stop: vi.fn(async () => set("stopping")) },
  } as unknown as SpaceClient;
  return { client, move, start };
}

function Call() {
  useCallEventToasts({});
  return (
    <>
      <RecordingRow onDone={() => undefined} />
      <ToastStack />
    </>
  );
}

async function mount(client: SpaceClient): Promise<ReactTestRenderer> {
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(
      <PreferencesProvider>
        {() => (
          <DeviceLayoutProvider>
            <PortalProvider>
              <ToastProvider>
                <ChalkProvider client={client}>
                  <Call />
                </ChalkProvider>
              </ToastProvider>
            </PortalProvider>
          </DeviceLayoutProvider>
        )}
      </PreferencesProvider>,
    );
  });
  if (!view) throw new Error("The call did not render");
  return view;
}

const row = (view: ReactTestRenderer) => view.root.findByProps({ testID: "more.recording", accessibilityRole: "button" });

type Rendered = ReturnType<ReactTestRenderer["toJSON"]>;
const textOf = (node: Rendered | string): string => {
  if (node === null) return "";
  if (typeof node === "string") return node;
  return Array.isArray(node) ? node.map(textOf).join("") : (node.children ?? []).map(textOf).join("");
};
/** What the notices say, one entry per notice, oldest first. */
function notices(view: ReactTestRenderer): string[] {
  const tree = view.toJSON();
  const stack = (Array.isArray(tree) ? tree : [tree]).find((node) => node?.props["testID"] === "frame.toasts");
  return (stack?.children ?? []).map(textOf);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  play.mockClear();
});

it("says the call is being recorded only once it is", async () => {
  const call = hostCall();
  const view = await mount(call.client);
  await act(async () => row(view).props.onPress());

  expect(call.start).toHaveBeenCalledOnce();
  expect(notices(view)).toEqual(["Starting recording…"]);
  expect(play).not.toHaveBeenCalled();

  await call.move("recording");
  expect(notices(view)).toEqual(["Recording started. Everyone in the call can see it."]);
  expect(play).toHaveBeenCalledOnce();
  await act(async () => view.unmount());
});

it("offers no stop until the recording runs", async () => {
  const call = hostCall();
  const view = await mount(call.client);
  await call.move("starting");
  expect(row(view).props).toMatchObject({ accessibilityLabel: "Starting recording…", accessibilityState: { disabled: true }, disabled: true });

  await call.move("recording");
  expect(row(view).props).toMatchObject({ accessibilityLabel: "Stop recording", accessibilityState: { disabled: false }, disabled: false });
  await act(async () => view.unmount());
});
