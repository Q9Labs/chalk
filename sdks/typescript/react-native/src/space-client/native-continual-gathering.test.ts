import { afterEach, expect, it, vi } from "vitest";
import { opaqueAccessGrant } from "../../../client/src/space-client/core.test.helpers";

const native = vi.hoisted(() => ({ platform: { OS: "ios" as "ios" | "android", isPad: false }, configurations: [] as unknown[] }));
vi.mock("react-native", () => ({ NativeModules: {}, Platform: native.platform, AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) } }));
vi.mock("@cloudflare/react-native-webrtc", () => ({
  RTCPeerConnection: class {
    constructor(configuration: unknown) {
      native.configurations.push(configuration);
      throw new Error("native media unavailable");
    }
  },
  mediaDevices: {},
}));
import { createNativeSpaceClient } from "./create-native-space-client";

afterEach(() => {
  vi.unstubAllGlobals();
  native.configurations.length = 0;
});

// iOS reads the policy only through patches/@cloudflare__react-native-webrtc@125.0.3.patch; Android reads it natively.
it.each(["ios", "android"] as const)("asks %s WebRTC to keep gathering, so a move to cellular finds the new network without an ICE restart", async (os) => {
  native.platform.OS = os;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ cancelled: true }), { status: 200, headers: { "Content-Type": "application/json" } })),
  );
  vi.stubGlobal(
    "WebSocket",
    class {
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      send = vi.fn();
      close = vi.fn();
    },
  );
  const client = createNativeSpaceClient({ space: "space-1", getAccess: async () => opaqueAccessGrant(`continual-${os}`), baseUrl: "https://api.chalk.test", microphone: false, camera: false });
  try {
    await expect(client.join()).rejects.toThrow();
    expect(native.configurations).toEqual([{ iceServers: [], bundlePolicy: "max-bundle", iceCandidatePoolSize: 1, continualGatheringPolicy: "gather_continually" }]);
  } finally {
    client.dispose();
  }
});
