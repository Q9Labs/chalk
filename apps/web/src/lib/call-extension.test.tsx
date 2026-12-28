// @vitest-environment jsdom
import type { SpaceClient } from "@q9labsai/chalk-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCallExtension } from "./call-extension";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

let shown: ReturnType<typeof useCallExtension>;
function Extension({ client, deadline, available }: { readonly client: SpaceClient; readonly deadline: string | null; readonly available: boolean }) {
  shown = useCallExtension(client, deadline, available);
  return null;
}

it("adds 30 minutes once, says so while it waits, and offers the button again when the new deadline arrives", async () => {
  let finish: () => void = () => undefined;
  const asked: number[] = [];
  const extendEpisode = (minutes: number) => {
    asked.push(minutes);
    return new Promise<void>((resolve) => (finish = resolve));
  };
  const client = { extendEpisode } as unknown as SpaceClient;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<Extension client={client} deadline="2026-12-23T14:05:00.000Z" available />));
  expect(shown.message).toBe("Need more time?");
  expect(shown.action?.label).toBe("Add 30 min");
  act(() => shown.action!.onClick());
  expect(asked).toEqual([30]);
  expect(shown.message).toBe("Adding time…");
  expect(shown.action).toBeUndefined();
  await act(async () => finish());
  act(() => root.render(<Extension client={client} deadline="2026-12-23T14:35:00.000Z" available />));
  expect(shown.message).toBe("Need more time?");
  expect(shown.action?.label).toBe("Add 30 min");
  act(() => root.unmount());
});

it("says when adding time failed, and offers no button to someone who cannot extend", async () => {
  const client = { extendEpisode: vi.fn(async () => Promise.reject(new Error("refused"))) } as unknown as SpaceClient;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<Extension client={client} deadline="2026-12-23T14:05:00.000Z" available />));
  await act(async () => shown.action!.onClick());
  expect(shown.message).toBe("Couldn’t add time. Try again.");
  expect(shown.action?.label).toBe("Add 30 min");
  act(() => root.render(<Extension client={client} deadline="2026-12-23T14:05:00.000Z" available={false} />));
  expect(shown.action).toBeUndefined();
  act(() => root.unmount());
});
