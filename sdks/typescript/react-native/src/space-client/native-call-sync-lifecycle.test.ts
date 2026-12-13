import type { SpaceSnapshot } from "@q9labsai/chalk-client";
import { expect, it } from "vitest";
import { createNativeCallSyncLifecycle } from "./native-call-sync-lifecycle";

function observeCall(initial: SpaceSnapshot["connection"]["status"] = "live") {
  let notifyDevice: ((state: string) => void) | undefined;
  let notifyCall: (() => void) | undefined;
  let status = initial;
  const appState = {
    currentState: "active",
    addEventListener(_event: "change", listener: (state: string) => void) {
      notifyDevice = listener;
      return {
        remove: () => {
          notifyDevice = undefined;
        },
      };
    },
  };
  const client = {
    getSnapshot: () => ({ connection: { status } }),
    subscribe(listener: () => void) {
      notifyCall = listener;
      return () => {
        notifyCall = undefined;
      };
    },
  };
  const events: string[] = [];
  const stop = createNativeCallSyncLifecycle(appState, () => client).subscribe((event) => events.push(event));
  return {
    events,
    stop,
    device: (state: string) => notifyDevice?.(state),
    connection: (next: typeof status) => {
      status = next;
      notifyCall?.();
    },
  };
}

// In a production class an iPad student switched apps 12 times; each switch closed Sync and cost a reconnect on return.
it("keeps Sync connected while a call is in the background, through app switches and reconnects", () => {
  const call = observeCall();
  call.device("inactive"); // Control Center or the app switcher.
  call.device("background");
  call.connection("reconnecting");
  call.device("active");
  call.device("background");
  call.connection("live");
  expect(call.events).toEqual(["active"]);
});

it("suspends Sync in the background once the call ends, and resumes it in the foreground", () => {
  const call = observeCall();
  call.device("background");
  call.connection("leaving");
  expect(call.events).toEqual(["active", "inactive"]);
  call.device("active");
  expect(call.events).toEqual(["active", "inactive", "active"]);
});

it("suspends Sync in the background before a call starts", () => {
  const call = observeCall("idle");
  call.device("background");
  call.connection("joining");
  expect(call.events).toEqual(["active", "inactive"]);
  call.connection("live");
  expect(call.events).toEqual(["active", "inactive", "active"]);
});

it("detaches both subscriptions", () => {
  const call = observeCall();
  call.device("background");
  call.connection("leaving");
  call.stop();
  call.device("active");
  call.connection("live");
  expect(call.events).toEqual(["active", "inactive"]);
});
