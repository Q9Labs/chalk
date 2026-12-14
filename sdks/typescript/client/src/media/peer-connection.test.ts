import { afterEach, describe, expect, it, vi } from "vitest";
import { roundTrip as createRoundTrip, waitForConnectionLive } from "./peer-connection";
import { SFUError } from "./types";

function peerWithICEState(iceConnectionState: RTCIceConnectionState): RTCPeerConnection {
  return { connectionState: "connecting", iceConnectionState } as RTCPeerConnection;
}

describe("waitForConnectionLive", () => {
  it("keeps a timeout retryable and records the ICE state that never established", async () => {
    const error = await waitForConnectionLive(peerWithICEState("checking"), () => {}, 1, "test peer timeout").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(SFUError);
    expect((error as SFUError).code).toBe("media_failed");
    expect((error as SFUError).options.iceConnectionState).toBe("checking");
  });

  it("records an established ICE state instead of blaming ICE for a whole-transport timeout", async () => {
    const error = await waitForConnectionLive(peerWithICEState("connected"), () => {}, 1, "test peer timeout").catch((cause: unknown) => cause);
    expect((error as SFUError).code).toBe("media_failed");
    expect((error as SFUError).options.iceConnectionState).toBe("connected");
  });
});

describe("connection deadlines on a slow link", () => {
  afterEach(() => vi.useRealTimers());
  // Episode 7e903896: an iPad on a 0.9 to 2.5 s round trip with bursty loss had six media sessions killed at 8 s while ICE and DTLS were still moving.
  it("gives a path that keeps moving a fresh window at each stage, and fails one that stops", async () => {
    vi.useFakeTimers();
    const peer = { connectionState: "connecting", iceConnectionState: "new" } as { connectionState: RTCPeerConnectionState; iceConnectionState: RTCIceConnectionState };
    const live = waitForConnectionLive(peer as RTCPeerConnection, () => {}, 8000);
    await vi.advanceTimersByTimeAsync(7000);
    peer.iceConnectionState = "checking";
    await vi.advanceTimersByTimeAsync(7000);
    peer.iceConnectionState = "connected";
    await vi.advanceTimersByTimeAsync(7000);
    peer.connectionState = "connected";
    await vi.advanceTimersByTimeAsync(20);
    await expect(live).resolves.toBeUndefined();

    peer.connectionState = "connecting";
    peer.iceConnectionState = "checking";
    const stalled = waitForConnectionLive(peer as RTCPeerConnection, () => {}, 8000).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(7000);
    peer.iceConnectionState = "disconnected";
    await vi.advanceTimersByTimeAsync(1100);
    expect(await stalled).toMatchObject({ code: "media_failed", options: { iceConnectionState: "disconnected" } });
  });

  it("scales the stall window with the measured round trip, between 8 and 30 seconds", () => {
    const roundTrip = createRoundTrip();
    expect(roundTrip.stallMs()).toBe(8000);
    for (const ms of [120, 90, 150, 110]) roundTrip.observe(ms);
    expect(roundTrip.stallMs()).toBe(8000);
    const slow = createRoundTrip();
    for (const ms of [2500, 1800, 2200, 900, 2400]) slow.observe(ms);
    expect(slow.stallMs()).toBeGreaterThan(15_000);
    slow.observe(60_000);
    expect(slow.stallMs()).toBe(30_000);
  });
});
