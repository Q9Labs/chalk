// @vitest-environment jsdom

import { act, Suspense, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { lazyBoard } from "./space-stage-content-tiles";

afterEach(() => vi.unstubAllGlobals());

it("offers to refresh the page when the board's code cannot be fetched, because this page can never load it", async () => {
  let refreshes = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { reload: () => (refreshes += 1) });
  const Board = lazyBoard(() => Promise.reject(new TypeError("Failed to fetch dynamically imported module")));
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <Suspense>
        <Board {...({} as ComponentProps<typeof Board>)} />
      </Suspense>,
    ),
  );

  const notice = container.querySelector('[role="alert"]');
  expect(notice?.textContent).toContain("The board could not load. Check your connection, then refresh the page.");
  await act(async () => notice?.querySelector("button")?.click());
  expect(refreshes).toBe(1);
  await act(async () => root.unmount());
});
