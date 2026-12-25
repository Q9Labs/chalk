// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientFailure, SpaceClient } from "@q9labsai/chalk-client";
import { SpaceClientContext } from "../../bindings/context";
import { useCallToasts } from "./useCallToasts";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const failure = (code: string, devices?: readonly ("microphone" | "camera")[]) => ({ code, message: "Failed", recoverable: true, devices }) as unknown as ClientFailure;

function Messages() {
  return useCallToasts().toasts.map((toast) => <p key={toast.id}>{toast.message}</p>);
}

/** The toasts a live call shows after the client reports these failures. */
async function toastsAfter(...failures: ClientFailure[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let report = (_event: { readonly error: ClientFailure }): void => undefined;
  const local = { microphone: { state: "disabled" }, camera: { state: "disabled" } };
  const client = {
    getSnapshot: () => ({ media: { local, screenShare: { state: "disabled" } } }),
    subscribe: () => () => undefined,
    on: (name: string, listener: typeof report) => {
      if (name === "error") report = listener;
      return () => undefined;
    },
  } as unknown as SpaceClient;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <SpaceClientContext.Provider value={client}>
        <Messages />
      </SpaceClientContext.Provider>,
    ),
  );
  for (const error of failures) await act(async () => report({ error }));
  const messages = [...container.querySelectorAll("p")].map((line) => line.textContent);
  act(() => root.unmount());
  return messages;
}

it("leaves a prompt the person blocked after joining to the card on the button, which a toast would cover", async () => {
  expect(await toastsAfter(failure("media.permission_denied", ["microphone", "camera"]))).toEqual([]);
});

it("still says so when a joined device failed in a way no card explains, or a later command failed", async () => {
  expect(await toastsAfter(failure("media.capture_failed", ["microphone"]))).toHaveLength(1);
  expect(await toastsAfter(failure("media.permission_denied"))).toHaveLength(1);
});
