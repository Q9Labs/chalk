import { afterEach, expect, it, vi } from "vitest";
import { opaqueAccessGrant } from "../../../client/src/space-client/core.test.helpers";

const native = vi.hoisted(() => ({ platform: { OS: "ios" as "ios" | "android", isPad: false }, modules: {} as { WebRTCModule?: object }, configurations: [] as unknown[] }));
vi.mock("react-native", () => ({ NativeModules: native.modules, Platform: native.platform, AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) } }));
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

const PATCHED_IOS = { continualGatheringPolicySupported: () => true };
const BASE = { iceServers: [], bundlePolicy: "max-bundle", iceCandidatePoolSize: 1 };

// iOS reads the policy only through patches/@cloudflare__react-native-webrtc@125.0.3.patch, which adds the
// method the SDK checks for. Android reads it natively. An unpatched iOS app keeps the configuration it had.
it.each([
  ["patched iOS", "ios", PATCHED_IOS, { ...BASE, continualGatheringPolicy: "gather_continually" }],
  ["Android", "android", {}, { ...BASE, continualGatheringPolicy: "gather_continually" }],
  ["unpatched iOS", "ios", {}, BASE],
] as const)("on %s, asks WebRTC for the policy only when native code reads it", async (_name, os, webrtc, configuration) => {
  native.platform.OS = os;
  native.modules.WebRTCModule = webrtc;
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
    expect(native.configurations).toEqual([configuration]);
  } finally {
    client.dispose();
  }
});
