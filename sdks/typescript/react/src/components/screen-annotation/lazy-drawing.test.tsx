// @vitest-environment jsdom

import { act, Suspense, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { lazyDocumentDrawing } from "../stage/lazy-document-drawing";
import { lazyShareDrawing } from "./lazy-drawing";

afterEach(() => vi.unstubAllGlobals());

const missing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));

const drawing = [
  { on: "a shared screen", Drawing: lazyShareDrawing(missing), props: (host: HTMLElement | null) => ({ headerHost: host, policyHost: null }) },
  { on: "your own share", Drawing: lazyShareDrawing(missing), props: (host: HTMLElement | null) => ({ headerHost: null, policyHost: host }) },
  { on: "a shared file", Drawing: lazyDocumentDrawing(missing), props: (host: HTMLElement | null) => ({ hosts: { dock: host } }) },
];

async function show(Drawing: unknown, props: object) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const Missing = Drawing as ComponentType<object>;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <p>what is shared</p>
        <Suspense>
          <Missing {...props} />
        </Suspense>
      </>,
    ),
  );
  return { container, close: () => act(async () => root.unmount()) };
}

it.each(drawing)("keeps $on on screen and offers to refresh the page when the drawing code cannot be fetched", async ({ Drawing, props }) => {
  let refreshes = 0;
  vi.stubGlobal("location", { reload: () => (refreshes += 1) });
  const controls = document.createElement("div");
  const { container, close } = await show(Drawing, props(controls));

  expect(container.textContent).toBe("what is shared");
  expect(controls.querySelector('[role="alert"]')?.textContent).toContain("Drawing could not load.");
  await act(async () => controls.querySelector("button")?.click());
  expect(refreshes).toBe(1);
  await close();
});

it.each(drawing)("shows only $on while the place for its drawing controls is not there yet", async ({ Drawing, props }) => {
  const { container, close } = await show(Drawing, props(null));
  expect(container.innerHTML).toBe("<p>what is shared</p>");
  await close();
});
