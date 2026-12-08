import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { bootstrap, createSfuHarness, fakeStream } from "./sfu.test.helpers";
import { ICE_DISCONNECTED_RESTART_MS, NO_CAPABILITIES } from "./sfu-limits";

// A page hidden past the SFU's ICE timeouts comes back to a session the SFU has closed.
const LONG_HIDE_MS = 30_000;
const session = (connectionId: string) => ({ ...bootstrap(connectionId), capabilities: { ...NO_CAPABILITIES, iceRestart: true } });

async function harness(replaceMediaConnection?: () => Promise<ReturnType<typeof session>>) {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  vi.stubGlobal("document", page);
  const setPage = (state: DocumentVisibilityState) => {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  const h = createSfuHarness({ bootstrap: session("connection-1"), replaceMediaConnection }, (autoConnect) => new FakePeerConnection(autoConnect));
  await h.client.start(fakeStream());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const longHide = () => {
    setPage("hidden");
    vi.setSystemTime(Date.now() + LONG_HIDE_MS);
    setPage("visible");
  };
  return { ...h, longHide };
}

const iceRestarts = (peer: FakePeerConnection) => peer.offerOptions.filter((options) => options?.iceRestart).length;

it("restarts ICE after a long hide when the app cannot open a fresh session", async () => {
  const h = await harness();
  h.longHide();
  h.peers[0].setStates("disconnected", "disconnected");
  await vi.advanceTimersByTimeAsync(ICE_DISCONNECTED_RESTART_MS + 100);
  expect(iceRestarts(h.peers[0])).toBe(1);
});

it("opens a fresh session for every long hide, not only the first", async () => {
  let replacements = 1;
  const h = await harness(async () => session(`connection-${++replacements}`));
  h.longHide();
  h.peers[0].setStates("disconnected", "disconnected");
  await vi.waitFor(() => expect(h.peers[1]?.connectionState).toBe("connected"));
  h.longHide();
  h.peers[1].setStates("disconnected", "disconnected");
  await vi.waitFor(() => expect(h.peers).toHaveLength(3));
  expect(replacements).toBe(3);
  expect(iceRestarts(h.peers[0]) + iceRestarts(h.peers[1])).toBe(0);
});
