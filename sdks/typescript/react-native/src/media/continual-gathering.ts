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
type StatsRow = { readonly id?: unknown; readonly type?: unknown; readonly bytesReceived?: unknown; readonly responsesReceived?: unknown };
type Progress = { readonly bytes: number | null; readonly responses: ReadonlyMap<string, number> };
type WatchNetwork = (onChange: () => void) => () => void;

/**
 * Turns a path change into an ICE restart only when continual gathering already moved the call.
 * A moved call is live and heard from the SFU during the grace window. The live states alone are not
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
    const decide = async (run: number, observed: ObservedConnection | undefined, before: Promise<Progress | null>) => {
      const moved = observed !== undefined && observed === connection() && live(observed) && received(await before, await readProgress(observed)) && live(observed);
      if (stopped || run !== check || moved) return;
      if (now() - lastRestartAt < NETWORK_RESTART_COOLDOWN_MS) return;
      lastRestartAt = now();
      onChange();
    };
    const stopWatching = watch(() => {
      const run = ++check;
      if (timer !== undefined) globalThis.clearTimeout(timer);
      const observed = connection();
      const before = observed ? readProgress(observed) : Promise.resolve(null);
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

/** Whether the connection heard from the SFU between two samples: media bytes, or an answer to a connectivity check on any pair. */
function received(before: Progress | null, after: Progress | null): boolean {
  if (!before || !after) return false;
  if (before.bytes !== null && after.bytes !== null && after.bytes > before.bytes) return true;
  for (const [pair, responses] of after.responses) if (responses > (before.responses.get(pair) ?? 0)) return true;
  return false;
}

/**
 * What the connection has heard so far. Transport bytes count media across pairs, so a switch to a new
 * pair keeps the total rising. Media bytes leave out connectivity checks, so an idle call that roamed
 * shows progress only as answers to checks on its new pair. Stats that cannot be read count as no
 * progress: the gate then restarts ICE, as it did before continual gathering.
 */
async function readProgress(connection: ObservedConnection): Promise<Progress | null> {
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
  const responses = new Map<string, number>();
  report.forEach((stat: StatsRow) => {
    if (stat.type === "candidate-pair" && typeof stat.id === "string" && typeof stat.responsesReceived === "number") responses.set(stat.id, stat.responsesReceived);
    if (typeof stat.bytesReceived !== "number") return;
    if (stat.type === "transport") transport = (transport ?? 0) + stat.bytesReceived;
    else if (stat.type === "candidate-pair") pairs = (pairs ?? 0) + stat.bytesReceived;
  });
  return { bytes: transport ?? pairs, responses };
}
