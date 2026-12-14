import { afterEach, expect, it, vi } from "vitest";
import { opaqueAccessGrant } from "../../../client/src/space-client/core.test.helpers";

vi.mock("react-native", () => ({
  NativeModules: { ChalkHostAppModule: { eventName: "ChalkNetworkPathChanged", hostAppId: "com.chalkmeet.app", appVersion: "2.4.1", addListener: () => undefined, removeListeners: () => undefined } },
  NativeEventEmitter: class {
    addListener() {
      return { remove: () => undefined };
    }
  },
  Platform: { OS: "android" },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock("@cloudflare/react-native-webrtc", () => ({
  RTCPeerConnection: class {
    constructor() {
      throw new Error("native media unavailable");
    }
  },
  mediaDevices: {},
}));
import { createChalkPublicClient } from "@q9labsai/chalk-client/invites";
import { CHALK_SDK_VERSION } from "../../../client/src/version";
import { createNativeSpaceClient, installNativeSession, withClientBuild } from "./create-native-space-client";

afterEach(() => vi.unstubAllGlobals());

// Runs first: a client created by another test would already have set the build.
it("names the native host app on requests made before any client exists, such as creating a Space", async () => {
  let baggage: string | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      baggage = new Request(input, init).headers.get("baggage");
      return new Response(null, { status: 500 });
    }),
  );
  installNativeSession();
  await expect(createChalkPublicClient({ baseUrl: "https://api.chalk.test" }).createPublicSpace({ displayName: "Ada" })).rejects.toThrow();
  const [session, ...build] = String(baggage).split(",");
  expect(session).toMatch(/^session\.id=[0-9a-f-]{36}$/);
  expect(build).toEqual(["host_app_id=com.chalkmeet.app", "app_version=2.4.1", `sdk_version=${CHALK_SDK_VERSION}`]);
});

it("names the native host app and versions on Chalk API requests and the Sync entry, though the User-Agent is bare okhttp", async () => {
  const baggage: (string | null)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      baggage.push(new Headers(init?.headers).get("baggage"));
      return new Response(JSON.stringify({ cancelled: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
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
  const client = createNativeSpaceClient({ space: "space-1", getAccess: async () => opaqueAccessGrant("native-host-app"), baseUrl: "https://api.chalk.test", microphone: false, camera: false });
  try {
    await expect(client.join()).rejects.toThrow();
    await vi.waitFor(() => expect(baggage.length).toBeGreaterThan(0));
    const [session, ...build] = (baggage[0] ?? "").split(",");
    expect(session).toMatch(/^session\.id=[0-9a-f-]{36}$/);
    expect(build).toEqual(["host_app_id=com.chalkmeet.app", "app_version=2.4.1", `sdk_version=${CHALK_SDK_VERSION}`]);
    expect(withClientBuild("wss://sync.chalk.test/v1/sync?participant_devices=1")).toBe(`wss://sync.chalk.test/v1/sync?participant_devices=1&host_app_id=com.chalkmeet.app&app_version=2.4.1&sdk_version=${CHALK_SDK_VERSION}`);
  } finally {
    client.dispose();
  }
});
