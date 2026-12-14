// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientFailure } from "@q9labsai/chalk-client";
import { resolveAccess } from "./resolve";
import { DeviceAccessStore } from "./store";
import type { DevicePorts } from "./ports";
import { useJoinRefusals } from "./useJoinRefusals";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

// A join that went ahead without the camera the browser blocked.
const joinedWithoutCamera = { code: "media.permission_denied", message: "Camera permission was denied", recoverable: true, devices: ["camera"] } as unknown as ClientFailure;

const blockedCamera: DevicePorts = {
  permissions: { query: async () => Object.assign(new EventTarget(), { state: "denied" }) },
  mediaDevices: undefined,
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  touchPoints: 0,
};

function Refusals({ store, retry }: { readonly store: DeviceAccessStore; readonly retry: (device: "microphone" | "camera") => Promise<unknown> }) {
  useJoinRefusals(store, joinedWithoutCamera, retry);
  return null;
}

it("opens the blocked-camera card once, so the call's every-second re-render cannot reopen it or pull focus from the chat box", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = new DeviceAccessStore(blockedCamera, async () => ({ resolveAccess }));
  const report = vi.spyOn(store, "report");
  store.subscribe(() => undefined);
  const retried: number[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  // The dock rebuilds its retry on every render, as SpaceView's clock does each second.
  const render = (turn: number) => root.render(<Refusals store={store} retry={async () => void retried.push(turn)} />);

  await act(async () => render(1));
  await vi.waitFor(() => expect(store.getSnapshot().issues.camera?.open).toBe(true));
  // The person clicks the chat box; the card closes.
  act(() => store.setOpen("camera", false));

  for (const turn of [2, 3, 4]) await act(async () => render(turn));

  expect(report).toHaveBeenCalledTimes(1);
  expect(store.getSnapshot().issues.camera?.open).toBe(false);
  // Try again still runs the newest command.
  await store.retry("camera");
  expect(retried).toEqual([4]);
  act(() => root.unmount());
});
