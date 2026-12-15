// With continual gathering, WebRTC keeps gathering after the first answer. When a phone moves
// from Wi-Fi to cellular it gathers on the new network, checks the SFU from there and nominates
// the new pair once the old one dies. The SFU is ICE-lite and follows every nomination, so media
// moves without an SDP round trip or new ICE credentials.
import { NativeModules, Platform } from "react-native";

type WebRTCNativeModule = { readonly continualGatheringPolicySupported?: unknown } | undefined;

/**
 * Whether this build's native WebRTC reads continualGatheringPolicy. Android always has. iOS reads it
 * only with patches/@cloudflare__react-native-webrtc@125.0.3.patch, which also adds the method this
 * checks for, so an unpatched iOS app keeps gathering once and restarting ICE on every path change.
 */
export function supportsContinualGathering(os: string = Platform.OS, webrtc: WebRTCNativeModule = NativeModules.WebRTCModule as WebRTCNativeModule): boolean {
  return os === "android" || (os === "ios" && typeof webrtc?.continualGatheringPolicySupported === "function");
}

/** Applies continual gathering to the configuration the shared SFU client builds. */
export function withContinualGathering<T extends object>(configuration: T): T & { readonly continualGatheringPolicy: "gather_continually" } {
  return { ...configuration, continualGatheringPolicy: "gather_continually" };
}

/** How long after a settled path change the connection gets to roam on its own before the client restarts ICE. */
export const NETWORK_HANDOFF_GRACE_MS = 3_000;
/** The least time between two network-driven ICE restarts, so a shaky radio cannot thrash them. */
export const NETWORK_RESTART_COOLDOWN_MS = 15_000;

// Structural, so React Native's peer connection fits as well as the browser's.
type ObservedConnection = { readonly connectionState: string; readonly iceConnectionState: string; getStats(): Promise<unknown> };
type StatsRow = { readonly type?: unknown; readonly bytesReceived?: unknown };
type WatchNetwork = (onChange: () => void) => () => void;

/**
 * Turns a path change into an ICE restart only when continual gathering already moved the call.
 * A moved call is live and received bytes during the grace window. The live states alone are not
 * enough: WebRTC keeps a dead Wi-Fi pair writable, so "connected", for about 5 s after its last
 * answer. Each change restarts the window, so a flapping radio is judged once it goes quiet.
 * A path still down after a restart is left to the client's disconnected and failed rungs.
 */
export function gateNetworkRestarts(watch: WatchNetwork, connection: () => ObservedConnection | undefined, now: () => number = Date.now): WatchNetwork {
  let lastRestartAt = Number.NEGATIVE_INFINITY;
  return (onChange) => {
    let check = 0;
    let stopped = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const decide = async (run: number, observed: ObservedConnection | undefined, before: Promise<number | null>) => {
      const moved = observed !== undefined && observed === connection() && live(observed) && received(await before, await bytesReceived(observed)) && live(observed);
      if (stopped || run !== check || moved) return;
      if (now() - lastRestartAt < NETWORK_RESTART_COOLDOWN_MS) return;
      lastRestartAt = now();
      onChange();
    };
    const stopWatching = watch(() => {
      const run = ++check;
      if (timer !== undefined) globalThis.clearTimeout(timer);
      const observed = connection();
      const before = observed ? bytesReceived(observed) : Promise.resolve(null);
      timer = globalThis.setTimeout(() => {
        timer = undefined;
        void decide(run, observed, before);
      }, NETWORK_HANDOFF_GRACE_MS);
    });
    return () => {
      stopped = true;
      if (timer !== undefined) globalThis.clearTimeout(timer);
      stopWatching();
    };
  };
}

function live(connection: ObservedConnection): boolean {
  return connection.connectionState === "connected" && (connection.iceConnectionState === "connected" || connection.iceConnectionState === "completed");
}

function received(before: number | null, after: number | null): boolean {
  return before !== null && after !== null && after > before;
}

/**
 * Bytes the connection has received on every candidate pair. Transport stats count across pairs,
 * so a switch to a new pair keeps the total rising. Stats that cannot be read count as no
 * progress: the gate then restarts ICE, as it did before continual gathering.
 */
async function bytesReceived(connection: ObservedConnection): Promise<number | null> {
  let report: unknown;
  try {
    report = await connection.getStats();
  } catch {
    return null;
  }
  // React Native returns its stats as a Map.
  if (!(report instanceof Map)) return null;
  let transport: number | null = null;
  let pairs: number | null = null;
  report.forEach((stat: StatsRow) => {
    if (typeof stat.bytesReceived !== "number") return;
    if (stat.type === "transport") transport = (transport ?? 0) + stat.bytesReceived;
    else if (stat.type === "candidate-pair") pairs = (pairs ?? 0) + stat.bytesReceived;
  });
  return transport ?? pairs;
}
