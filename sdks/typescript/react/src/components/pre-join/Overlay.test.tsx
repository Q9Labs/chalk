// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useDismiss } from "./Overlay";

afterEach(() => document.body.replaceChildren());

// React 18 detaches a ref by calling it with null and ignores any cleanup it returns, so the hook must remove its own listeners.
it("stops listening once its element detaches through a null ref, as React 18 does", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const closes: string[] = [];
  let attach: ((element: HTMLDivElement | null) => void) | undefined;
  function Probe() {
    attach = useDismiss<HTMLDivElement>(true, () => closes.push("closed"));
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Probe />));
  const first = document.body.appendChild(document.createElement("div"));
  const second = document.body.appendChild(document.createElement("div"));

  attach?.(first);
  attach?.(null);
  attach?.(second);
  second.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(closes).toEqual([]);

  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(closes).toEqual(["closed"]);

  attach?.(null);
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(closes).toEqual(["closed"]);
  await act(async () => root.unmount());
});
