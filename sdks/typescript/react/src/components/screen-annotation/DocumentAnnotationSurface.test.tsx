// @vitest-environment jsdom
import type { DocumentAnnotationClient, DocumentAnnotationState, DocumentAnnotationTarget, ScreenAnnotationSnapshot } from "@q9labsai/chalk-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import DocumentAnnotationSurface from "./DocumentAnnotationSurface";

afterEach(() => document.body.replaceChildren());

const me = "malik";

function stateFor(target: DocumentAnnotationTarget): DocumentAnnotationState {
  return {
    layer: { layer_id: "00000000-0000-4000-8000-000000000001", document_id: target.document_id, page: target.page, sharer_id: "nora", frame: { width: 850, height: 1100 } },
    revision: 1,
    fence: 1,
    paused: false,
    access: { draw_policy: "everyone", default_color: "#3b82f6", can_draw: true, can_moderate: false, can_manage_policy: false, requests: [] },
    marks: [],
  };
}

function annotations(): DocumentAnnotationClient {
  const listeners = new Set<() => void>();
  let snapshot: ScreenAnnotationSnapshot<DocumentAnnotationState> = { status: "ready", state: null, presence: [] };
  const show = (target: DocumentAnnotationTarget) => {
    snapshot = { status: "ready", state: stateFor(target), presence: [] };
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    serverNowMs: () => 1000,
    setPresence: () => undefined,
    dispatch: async () => ({ kind: "rejected", reason: "forbidden" }),
    watch(target) {
      show(target);
      return { show, release: () => undefined };
    },
  } as DocumentAnnotationClient;
}

function render(zoomed: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hosts = { ink: document.createElement("div"), entry: document.createElement("div"), dock: document.createElement("div") };
  document.body.append(hosts.ink, hosts.entry, hosts.dock);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const client = annotations();
  const view = (next: boolean) => <DocumentAnnotationSurface client={client} documentId="doc" page={3} presenterName="Nora Patel" actorId={me} actorName="Malik" people={[]} zoomed={next} hosts={hosts} />;
  act(() => root.render(view(zoomed)));
  const canvas = () => hosts.ink.querySelector<HTMLCanvasElement>("canvas[data-part=screen-annotation-layer]");
  const button = (label: string) => hosts.dock.querySelector<HTMLButtonElement>(`[aria-label='${label}']`);
  return { canvas, button, rerender: (next: boolean) => act(() => root.render(view(next))) };
}

it("lets a swipe on a zoomed page scroll it until a drawing tool is picked", () => {
  const surface = render(true);
  expect(surface.button("Move page")?.getAttribute("aria-pressed")).toBe("true");
  expect(surface.canvas()?.style.pointerEvents).toBe("none");
  expect(surface.canvas()?.style.touchAction).toBe("");

  act(() => surface.button("Pen")?.click());
  expect(surface.button("Move page")?.getAttribute("aria-pressed")).toBe("false");
  expect(surface.canvas()?.style.pointerEvents).toBe("auto");
  expect(surface.canvas()?.style.touchAction).toBe("none");

  act(() => surface.button("Move page")?.click());
  expect(surface.canvas()?.style.pointerEvents).toBe("none");
});

it("draws straight away on a fitted page, and moves again when the page is zoomed", () => {
  const surface = render(false);
  expect(surface.button("Move page")).toBeNull();
  expect(surface.canvas()?.style.pointerEvents).toBe("auto");
  surface.rerender(true);
  expect(surface.canvas()?.style.pointerEvents).toBe("none");
  expect(surface.button("Move page")?.getAttribute("aria-pressed")).toBe("true");
});

it("says why a mark was refused", async () => {
  const surface = render(false);
  const canvas = surface.canvas();
  if (!canvas) throw new Error("No drawing layer");
  Object.defineProperties(canvas, { clientWidth: { value: 850 }, clientHeight: { value: 1100 }, setPointerCapture: { value: () => undefined } });
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 850, 1100);
  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 200 });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    canvas.dispatchEvent(event);
  };
  await act(async () => {
    pointer("pointerdown", 100);
    pointer("pointerup", 300);
  });
  expect(document.querySelector("[role=alert]")?.textContent).toBe("You don't have permission to draw.");
});
