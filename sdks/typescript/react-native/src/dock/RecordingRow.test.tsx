import { callEvents, type CallEvent, type SpaceClient, type SpaceSnapshot } from "@q9labsai/chalk-client";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";

/** Sounds the phone has played. */
const speaker = vi.hoisted(() => ({ played: 0 }));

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
vi.mock("expo-audio", () => ({ createAudioPlayer: () => ({ play: () => void speaker.played++, seekTo: async () => undefined, remove: () => undefined }) }));

import { ChalkProvider } from "../context/space-client-context";
import { DeviceLayoutProvider } from "../frame/device-layout";
import { PortalProvider } from "../frame/portal";
import { PreferencesProvider } from "../frame/preferences";
import { ToastProvider, ToastStack } from "../primitives/toast/ToastStack";
import { useCallEventToasts } from "../toasts/CallEventToasts";
import { RecordingRow } from "./RecordingRow";

type Status = NonNullable<SpaceSnapshot["recording"]["current"]>["status"];
type CallEventHandler = (payload: { readonly event: CallEvent }) => void;

const AUTOMATIC = "6f1c2f0e-3b7a-5c1d-9e42-0a1b2c3d4e5f";
const BY_A_HOST = "6f1c2f0e-3b7a-4c1d-9e42-0a1b2c3d4e5f";
const people = (microphone: "active" | "inactive") => ({ roster: [{ participantId: "me", media: { microphone, camera: "inactive", screenShare: "inactive" } }] });

/** A host's call. `move` is the server changing the recording. Every change sends the call events the real client works out from it. */
function hostCall(recordingId = BY_A_HOST) {
  let snapshot = {
    participants: people("inactive"),
    self: { participantId: "me", can: () => true },
    connection: { status: "live" },
    media: { local: { microphone: {} }, incomingRequests: [], selection: {}, devices: { microphones: [], cameras: [] } },
    reactions: { active: [] },
    recording: { current: null },
  } as unknown as SpaceSnapshot;
  const listeners = new Set<() => void>();
  const handlers = new Set<CallEventHandler>();
  const update = (change: object) => {
    const previous = snapshot;
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
    for (const event of callEvents(previous, snapshot)) for (const handler of handlers) handler({ event });
  };
  const set = (status: Status) => update({ recording: { current: { recordingId, status, failureCode: null } } });
  const setMicrophone = (state: "active" | "inactive") => act(async () => update({ participants: people(state) }));
  const move = (status: Status) => act(async () => set(status));
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    on: (name: string, handler: CallEventHandler) => {
      if (name === "callEvent") handlers.add(handler);
      return () => handlers.delete(handler);
    },
    recording: { start: async () => set("starting"), stop: async () => set("stopping") },
  } as unknown as SpaceClient;
  return { client, move, setMicrophone };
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
  speaker.played = 0;
});

it("says the call is being recorded only once it is", async () => {
  const call = hostCall();
  const view = await mount(call.client);
  await act(async () => row(view).props.onPress());

  expect(notices(view)).toEqual(["Starting recording…"]);
  expect(speaker.played).toBe(0);

  await call.move("recording");
  expect(notices(view)).toEqual(["Recording started. Everyone can see it."]);
  expect(speaker.played).toBe(1);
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

it("says an automatic recording runs once a mic is on", async () => {
  const call = hostCall(AUTOMATIC);
  const view = await mount(call.client);
  await call.move("starting");
  expect(row(view).props).toMatchObject({ accessibilityLabel: "Records once a mic is on", accessibilityState: { disabled: true }, disabled: true });

  await call.setMicrophone("active");
  expect(row(view).props).toMatchObject({ accessibilityLabel: "Starting recording…", accessibilityState: { disabled: true }, disabled: true });
  await act(async () => view.unmount());
});

it("says the recording is stopping, and says once that it stopped", async () => {
  const call = hostCall();
  const view = await mount(call.client);
  const stopped = () => notices(view).filter((notice) => notice === "Recording stopped");
  await call.move("recording");
  await act(async () => row(view).props.onPress());
  expect(row(view).props).toMatchObject({ accessibilityLabel: "Stopping recording…", accessibilityState: { disabled: true }, disabled: true });
  expect(stopped()).toHaveLength(1);

  await call.move("stopped");
  expect(stopped()).toHaveLength(1);
  expect(row(view).props).toMatchObject({ accessibilityLabel: "Start recording", disabled: false });
  await act(async () => view.unmount());
});
