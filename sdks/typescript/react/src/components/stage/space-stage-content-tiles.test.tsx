// @vitest-environment jsdom

import { act, Suspense, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { lazyBoard, lazyDocumentView } from "./space-stage-content-tiles";

afterEach(() => vi.unstubAllGlobals());

const missing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));

it.each([
  { content: "board", Content: lazyBoard(missing) },
  { content: "file", Content: lazyDocumentView(missing) },
])("offers to refresh the page when the code of the $content cannot be fetched, because this page can never load it", async ({ content, Content }) => {
  let refreshes = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { reload: () => (refreshes += 1) });
  const Missing = Content as ComponentType;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <Suspense>
        <Missing />
      </Suspense>,
    ),
  );

  const notice = container.querySelector('[role="alert"]');
  expect(notice?.textContent).toContain(`The ${content} could not load. Check your connection, then refresh the page.`);
  await act(async () => notice?.querySelector("button")?.click());
  expect(refreshes).toBe(1);
  await act(async () => root.unmount());
});
