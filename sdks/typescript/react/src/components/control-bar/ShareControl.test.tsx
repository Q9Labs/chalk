// @vitest-environment jsdom
import type { ScreenShareOptions } from "@q9labsai/chalk-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ShareControl } from "./ShareControl";

afterEach(() => document.body.replaceChildren());

it("starts a share on the tab picker, with the tab's sound, until the person picks another source", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const started: ScreenShareOptions[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<ShareControl sharing={false} onStart={(options) => void started.push(options)} />));
  act(() => document.querySelector<HTMLButtonElement>("[aria-label='Share screen']")?.click());
  expect(started).toEqual([{ surface: "browser", audio: true }]);
  act(() => root.unmount());
});
