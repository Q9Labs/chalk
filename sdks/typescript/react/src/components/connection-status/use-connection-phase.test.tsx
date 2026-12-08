// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ConnectionPhase, RECONNECT_NOTICE_MS, SERVER_DRAIN_GRACE_MS, useConnectionPhase } from "./use-connection-phase";

type Status = Parameters<typeof useConnectionPhase>[0];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function mount() {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let phase: ConnectionPhase = { kind: "live" };
  function Probe({ status, serverDrain }: { readonly status: Status; readonly serverDrain: boolean }) {
    phase = useConnectionPhase(status, serverDrain);
    return null;
  }
  const show = (status: Status, serverDrain = false) => act(() => root.render(<Probe status={status} serverDrain={serverDrain} />));
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  return { show, wait, phase: () => phase };
}

it("keeps a Sync drain that recovers within the grace out of sight, with no return toast", () => {
  const { show, wait, phase } = mount();
  show("live");
  show("reconnecting", true);
  wait(SERVER_DRAIN_GRACE_MS - 100);
  expect(phase().kind).toBe("live");
  show("live");
  expect(phase().kind).toBe("live");
});

it("shows a Sync drain that outlasts the grace like any other drop", () => {
  const { show, wait, phase } = mount();
  show("live");
  show("reconnecting", true);
  wait(SERVER_DRAIN_GRACE_MS);
  expect(phase().kind).toBe("reconnecting");
  wait(RECONNECT_NOTICE_MS);
  show("live");
  expect(phase().kind).toBe("reconnected");
});

it("shows a network drop at once, so the card keeps its 2 s notice", () => {
  const { show, phase } = mount();
  show("live");
  show("reconnecting");
  expect(phase().kind).toBe("reconnecting");
});

it("never hides an outage again once it shows, so a returning drain flag cannot raise a false return toast", () => {
  const { show, wait, phase } = mount();
  show("live");
  show("reconnecting", true);
  show("reconnecting", false);
  expect(phase().kind).toBe("reconnecting");
  // Media recovers, so the drain flag comes back, while Sync is still reconnecting well past the notice delay.
  show("reconnecting", true);
  wait(RECONNECT_NOTICE_MS + SERVER_DRAIN_GRACE_MS);
  expect(phase().kind).toBe("reconnecting");
  show("live");
  expect(phase().kind).toBe("reconnected");
});

it("stops hiding the moment media drops too", () => {
  const { show, phase } = mount();
  show("live");
  show("reconnecting", true);
  expect(phase().kind).toBe("live");
  show("reconnecting", false);
  expect(phase().kind).toBe("reconnecting");
});
