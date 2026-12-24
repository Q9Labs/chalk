// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WhiteboardViewProps } from "../whiteboard-view/WhiteboardView";
import { WHITEBOARD_ITEM_ID } from "./stage-items";
import { renderBoardContentTile } from "./space-stage-content-tiles";

vi.mock("../board/Board", () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("offers to refresh the page when the board's code is gone, because this page can never load it", async () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...globalThis.location, reload });
  await act(async () =>
    root.render(
      renderBoardContentTile({
        item: { kind: "whiteboard", id: WHITEBOARD_ITEM_ID },
        context: { active: true, primary: true, pinned: false, hidden: false, style: undefined, onClick: undefined, onDoubleClick: undefined },
        whiteboard: { isOpen: true, props: {} as WhiteboardViewProps },
        tiles: [],
        followed: null,
        follow: vi.fn(),
        canFollow: false,
        colorScheme: "light",
      }),
    ),
  );

  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("The board could not load"));
  const notice = container.querySelector('[role="alert"]');
  expect(notice?.textContent).toContain("refresh the page");

  await act(async () => notice?.querySelector("button")?.click());
  expect(reload).toHaveBeenCalledOnce();
});
