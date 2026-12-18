// @vitest-environment jsdom
import type { AnnotationLayerState, ScreenAnnotationClient } from "@q9labsai/chalk-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useAnnotationCommand } from "./use-annotation-actions";

afterEach(() => document.body.replaceChildren());

const state = {
  layer: { layer_id: "00000000-0000-4000-8000-000000000001", document_id: "doc", page: 1, sharer_id: "nora", frame: { width: 850, height: 1100 } },
  revision: 1,
  fence: 1,
  paused: false,
  access: { draw_policy: "everyone", default_color: "#3b82f6", can_draw: true, can_moderate: false, can_manage_policy: false, requests: [] },
  marks: [],
} as unknown as AnnotationLayerState;
const client = { getSnapshot: () => ({ status: "ready", state, presence: [] }) } as unknown as ScreenAnnotationClient<AnnotationLayerState>;

function harness() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let actions: ReturnType<typeof useAnnotationCommand> | undefined;
  function Probe() {
    actions = useAnnotationCommand(client, state);
    return <p>{actions.feedback?.message ?? ""}</p>;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<Probe />));
  return { actions: () => actions!, shown: () => document.body.textContent };
}

it("clears a failed mark's error when a later mark is accepted", () => {
  const view = harness();
  act(() => view.actions().onMarkError("The mark could not be applied."));
  expect(view.shown()).toBe("The mark could not be applied.");
  act(() => view.actions().onAccepted());
  expect(view.shown()).toBe("");
});

it("keeps a failed save or action on screen when a later mark is accepted, since the mark did not retry it", () => {
  const view = harness();
  act(() => view.actions().onError("The annotated frame could not be saved."));
  act(() => view.actions().onAccepted());
  expect(view.shown()).toBe("The annotated frame could not be saved.");
});
