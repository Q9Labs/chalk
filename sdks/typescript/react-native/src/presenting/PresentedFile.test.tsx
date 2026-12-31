import type { PresentingDocument, SpaceClient, SpaceSnapshot } from "@q9labsai/chalk-client";
import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import { ChalkProvider } from "../context/space-client-context";
import { PresentedFile } from "./PresentedFile";

type HostProps = { readonly children?: ReactNode | ((state: { readonly pressed: boolean }) => ReactNode); readonly [key: string]: unknown };
type Handler = (event: Readonly<Record<string, number>>, finished?: boolean) => void;

const touch = vi.hoisted(() => ({ handlers: {} as Record<string, (event: Readonly<Record<string, number>>, finished?: boolean) => void> }));

vi.mock("react-native", async () => {
  const react = await import("react");
  const host = (tag: string) => {
    function Host({ children, ...rest }: HostProps) {
      return react.createElement(tag, rest, children instanceof Function ? children({ pressed: false }) : children);
    }
    return Host;
  };
  return {
    ActivityIndicator: host("ActivityIndicator"),
    Image: host("Image"),
    NativeModules: {},
    Platform: { OS: "android" },
    Pressable: host("Pressable"),
    StyleSheet: { create: <Styles,>(styles: Styles) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Text: host("Text"),
    View: host("View"),
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView" },
  Easing: { bezier: () => () => 0, out: (easing: unknown) => easing, cubic: () => 0 },
  ReduceMotion: { System: "system" },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withTiming: (value: unknown) => value,
}));
vi.mock("react-native-gesture-handler", () => {
  const gesture = (name: string) => {
    const self: Record<string, unknown> = {};
    for (const option of ["numberOfTaps", "runOnJS", "averageTouches"]) self[option] = () => self;
    for (const event of ["onStart", "onChange", "onEnd"]) {
      self[event] = (handler: Handler) => {
        touch.handlers[`${name}.${event}`] = handler;
        return self;
      };
    }
    return self;
  };
  const together = () => ({});
  return { Gesture: { Tap: () => gesture("tap"), Pan: () => gesture("pan"), Pinch: () => gesture("pinch"), Race: together, Simultaneous: together }, GestureDetector: ({ children }: { readonly children: ReactNode }) => children };
});
vi.mock("react-native-svg", () => ({ default: "Svg", Circle: "Circle", Path: "Path", Rect: "Rect" }));
vi.mock("react-native-webview", () => ({ default: "WebView" }));
vi.mock("expo-file-system", () => ({ File: "File" }));

const documentId = "worksheet";
const teacher = "teacher";

function call(selfId = "student") {
  const listeners = new Set<() => void>();
  const turned: number[] = [];
  let document: PresentingDocument = { documentId, presenterId: teacher, page: 1, zoom: 100, view: null, startedAtMs: 1 };
  let status = "ready";
  const pages = [1, 2, 3].map((page) => ({ page, width: 1_236, height: 1_600, status: "ready", imageUrl: `https://files.example/${page}.webp` }));
  let snapshot: SpaceSnapshot;
  const publish = () => {
    const manifest = { documentId, attachmentId: "a", fileName: "worksheet.pdf", status, pageCount: 3, pages, ...(status === "failed" ? { failure: { code: "locked", message: "It is password protected." } } : {}) };
    snapshot = { self: { participantId: selfId }, participants: { roster: [{ participantId: teacher, displayName: "Nora Blake" }] }, presenting: { documents: [document], manifests: { [documentId]: manifest } } } as unknown as SpaceSnapshot;
    for (const listener of listeners) listener();
  };
  publish();
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    presenting: { setPage: async (_id: string, page: number) => void turned.push(page) },
  } as unknown as SpaceClient;
  return {
    client,
    turned,
    present: (next: Partial<PresentingDocument>) => {
      document = { ...document, ...next };
      act(publish);
    },
    prepare: (next: string) => {
      status = next;
      act(publish);
    },
  };
}

function open(client: SpaceClient, mini = false) {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(createElement(ChalkProvider, { client }, <PresentedFile documentId={documentId} height={600} mini={mini} onShowInSpotlight={() => undefined} width={374} />));
  });
  const root = renderer!.root;
  const box = () => Object.assign({}, ...root.findAll((node) => (node.type as unknown) === "View" && node.props.testID === "file.page").flatMap((node) => node.props.style)) as { readonly left: number; readonly top: number; readonly width: number };
  return {
    box,
    page: () => root.findAll((node) => (node.type as unknown) === "Image").map((node) => node.props.accessibilityLabel),
    has: (testID: string) => root.findAllByProps({ testID }).length > 0,
    press: (testID: string) =>
      act(() =>
        root
          .findAllByProps({ testID })
          .find((node) => node.props.onPress)!
          .props.onPress(),
      ),
    text: () => JSON.stringify(renderer!.toJSON()),
  };
}

beforeEach(() => {
  touch.handlers = {};
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

it("shows the presenter's page and moves with them", () => {
  const { client, present } = call();
  const file = open(client);
  expect(file.page()).toEqual(["worksheet.pdf, page 1"]);
  present({ page: 2 });
  expect(file.page()).toEqual(["worksheet.pdf, page 2"]);
  present({ zoom: 200, view: { x: 65_535, y: 0 } });
  expect(file.box()).toMatchObject({ left: -374, top: 8, width: 748 });
  expect(file.has("file.back")).toBe(false);
});

it("stays on the page a student turned to, until they go back to the presenter", () => {
  const { client, present, turned } = call();
  const file = open(client);
  file.press("file.next");
  present({ page: 3 });
  expect(file.page()).toEqual(["worksheet.pdf, page 2"]);
  expect(turned).toEqual([]);
  file.press("file.back");
  expect(file.page()).toEqual(["worksheet.pdf, page 3"]);
  expect(file.has("file.back")).toBe(false);
});

it("lets a student zoom in on a question without losing the presenter's page turns for good", () => {
  const { client, present } = call();
  const file = open(client);
  act(() => touch.handlers["pinch.onStart"]?.({}));
  act(() => touch.handlers["pinch.onChange"]?.({ scaleChange: 2, focalX: 187, focalY: 300 }));
  expect(file.box().width).toBeCloseTo(748);
  expect(file.has("file.back")).toBe(true);
  act(() => touch.handlers["pinch.onChange"]?.({ scaleChange: 0.4, focalX: 187, focalY: 300 }));
  expect(file.box().width).toBeCloseTo(374);
  expect(file.has("file.back")).toBe(false);
  present({ page: 2 });
  expect(file.page()).toEqual(["worksheet.pdf, page 2"]);
});

it("does not leave the presenter when a finger slides over a page that fits", () => {
  const { client } = call();
  const file = open(client);
  act(() => touch.handlers["pan.onStart"]?.({}));
  act(() => touch.handlers["pan.onChange"]?.({ changeX: 80, changeY: 40 }));
  expect(file.has("file.back")).toBe(false);
});

it("turns the page for everyone when this person presents the file", () => {
  const { client, turned } = call(teacher);
  open(client).press("file.next");
  expect(turned).toEqual([2]);
});

it("says that a file is on its way, and why one could not be opened", () => {
  const { client, prepare } = call();
  prepare("preparing");
  const file = open(client);
  expect(file.text()).toContain("Nora is opening a file");
  prepare("failed");
  expect(file.text()).toContain("Couldn’t open worksheet.pdf");
  expect(file.text()).toContain("It is password protected.");
  prepare("ready");
  expect(file.page()).toEqual(["worksheet.pdf, page 1"]);
});

it("names the file on a small tile", () => {
  const { client } = call();
  const file = open(client, true);
  expect(file.page()).toEqual(["worksheet.pdf, page 1"]);
  expect(file.text()).toContain("Show worksheet.pdf in spotlight");
  expect(file.has("file.next")).toBe(false);
});
