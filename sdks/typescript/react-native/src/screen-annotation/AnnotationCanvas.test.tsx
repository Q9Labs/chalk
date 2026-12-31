import { Fragment, type ForwardedRef, type JSX } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import { AnnotationCanvas, type AnnotationScene } from "./AnnotationCanvas";

type CapturedWebViewProps = {
  readonly allowingReadAccessToURL?: string;
  readonly source?: { readonly uri?: string };
  readonly renderError?: (domain: string | undefined, code: number, description: string) => JSX.Element;
  readonly onError?: (event: { readonly nativeEvent: { readonly description: string } }) => void;
  readonly onMessage?: (event: { readonly nativeEvent: { readonly data: string } }) => void;
};

const webview = vi.hoisted(() => ({
  mounts: [] as string[],
  props: [] as CapturedWebViewProps[],
  scripts: [] as string[],
}));

vi.mock("react-native", () => ({
  StyleSheet: {
    absoluteFill: { position: "absolute" },
    create: <Styles,>(styles: Styles) => styles,
  },
  View: "View",
}));

vi.mock("expo-file-system", () => ({
  File: class {
    readonly size = 0;
  },
}));

vi.mock("react-native-webview", async () => {
  const React = await import("react");
  return {
    default: React.forwardRef(function MockWebView(props: CapturedWebViewProps, ref: ForwardedRef<unknown>) {
      webview.props.push(props);
      React.useImperativeHandle(ref, () => ({ injectJavaScript: (script: string) => webview.scripts.push(script) }));
      React.useEffect(() => {
        webview.mounts.push("mount");
        return () => {
          webview.mounts.push("unmount");
        };
      }, []);
      return null;
    }),
  };
});

const rendererUrl = "file:///Applications/Chalk.app/ChalkAnnotation.bundle/chalk-annotation/index.html";
const scene = {
  rect: { x: 0, y: 0, width: 320, height: 180 },
  clip: { x: 0, y: 0, width: 320, height: 180 },
  sharerId: "sharer",
  paused: false,
  marks: [],
  revision: 1,
};

function renderCanvas(ready: boolean[] = [], failures: string[] = []): ReactTestRenderer {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(<AnnotationCanvas rendererUrl={rendererUrl} scene={scene} presence={[]} nowMs={0} onReady={(value) => ready.push(value)} onHit={() => undefined} onBakedInk={() => undefined} onFailure={(reason) => failures.push(reason)} />);
  });
  if (!renderer) throw new Error("The annotation canvas did not render");
  return renderer;
}

beforeEach(() => {
  webview.mounts.length = 0;
  webview.props.length = 0;
  webview.scripts.length = 0;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

it("grants the renderer directory and keeps WebView error chrome empty", () => {
  renderCanvas();

  const props = webview.props[0];
  expect(props?.source).toEqual({ uri: rendererUrl });
  expect(props?.allowingReadAccessToURL).toBe("file:///Applications/Chalk.app/ChalkAnnotation.bundle/chalk-annotation/");
  expect(props?.renderError?.(undefined, 0, "outside the sandbox").type).toBe(Fragment);
});

it("retries a failed renderer once, then removes the annotation overlay", () => {
  const ready: boolean[] = [];
  const failures: string[] = [];
  const renderer = renderCanvas(ready, failures);
  expect(webview.mounts).toEqual(["mount"]);

  act(() => webview.props.at(-1)?.onMessage?.({ nativeEvent: { data: "annotation-loaded" } }));
  expect(ready).toEqual([true]);

  act(() => webview.props.at(-1)?.onError?.({ nativeEvent: { description: "outside the sandbox" } }));
  expect(webview.mounts).toEqual(["mount", "unmount", "mount"]);
  expect(renderer.toJSON()).not.toBeNull();

  act(() => webview.props.at(-1)?.onError?.({ nativeEvent: { description: "outside the sandbox" } }));
  expect(webview.mounts).toEqual(["mount", "unmount", "mount", "unmount"]);
  expect(renderer.toJSON()).toBeNull();
  expect(ready).toEqual([true, false, false]);
  expect(failures).toEqual(["load"]);
});

it("sends a page of marks once, then only where the page moved to", () => {
  const painted: AnnotationScene[] = [];
  const window = { chalkAnnotationScene: (next: AnnotationScene) => painted.push(next) };
  const run = () => webview.scripts.splice(0).map((script) => (new Function("window", script)(window), script.length));
  const line = { draft: { kind: "pen", mark_id: "mark", points: Array.from({ length: 500 }, (_, at) => ({ x: at, y: at })) }, created_revision: 1, expires_at_ms: null };
  const canvas = (next: object) => <AnnotationCanvas rendererUrl={rendererUrl} scene={{ ...scene, ...next } as AnnotationScene} presence={[]} nowMs={0} onReady={() => undefined} onHit={() => undefined} onBakedInk={() => undefined} />;
  const marks = [line];
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(canvas({ marks }));
  });
  act(() => webview.props.at(-1)?.onMessage?.({ nativeEvent: { data: "annotation-loaded" } }));
  run();
  expect(painted.at(-1)).toEqual({ ...scene, marks });

  const moved = { x: 0, y: -40, width: 640, height: 360 };
  act(() => renderer?.update(canvas({ marks, rect: moved })));
  expect(Math.max(...run())).toBeLessThan(500);
  expect(painted.at(-1)).toEqual({ ...scene, marks, rect: moved });

  act(() => renderer?.update(canvas({ marks: [], rect: moved, revision: 2 })));
  run();
  expect(painted.at(-1)).toEqual({ ...scene, marks: [], rect: moved, revision: 2 });
});
