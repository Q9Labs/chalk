/**
 * One answer to "how much local processing can this device afford", shared by every module that
 * scales its work: noise suppression, camera encoding, tile limits and future effects.
 *
 * The tier comes from three signals. Static hints (cores, memory, phone or desktop) answer at once.
 * A cached micro-benchmark then caps that answer, so a slow eight-core budget phone is not called
 * `high`. While a call runs, a watchdog steps the tier down one level when a consumer reports a
 * sustained overrun, WebRTC says the CPU limits quality, or the platform reports thermal pressure.
 * The tier never climbs back up during a session, so a struggling device does not flap.
 */
export type DeviceTier = "low" | "medium" | "high";
/** Why the tier has its current value. */
export type DeviceTierReason = "static" | "benchmark" | "overrun" | "cpu_limited" | "thermal";
export type DeviceTierState = { readonly tier: DeviceTier; readonly reason: DeviceTierReason };
export type ThermalState = "nominal" | "fair" | "serious" | "critical";

/** What the platform says about the hardware before anything runs. */
export type DeviceHints = {
  readonly cores?: number;
  /** Gigabytes, as `navigator.deviceMemory` rounds it, or the physical RAM a native platform reports. */
  readonly memoryGb?: number;
  readonly mobile: boolean;
  /** WebAssembly SIMD, which every neural engine needs. Absent means unknown and is not held against the device. */
  readonly wasmSimd?: boolean;
};

/** Synchronous key-value storage: `localStorage` on the web, a native store on iOS and Android. */
export type DeviceTierStorage = { readonly getItem: (key: string) => string | null; readonly setItem: (key: string, value: string) => void };

export type DeviceTierOptions = {
  readonly hints: DeviceHints;
  readonly storage?: DeviceTierStorage;
  /** Keys the cached benchmark, so a new release measures again. */
  readonly appVersion: string;
  /** Returns operations per millisecond. Runs at most once per app version. */
  readonly benchmark?: () => number;
  readonly now?: () => number;
};

export type DeviceCapability = {
  readonly getState: () => DeviceTierState;
  readonly subscribe: (listener: (state: DeviceTierState) => void) => () => void;
  /** Runs the cached benchmark if this version has not measured yet. Call it off the join path. */
  readonly measure: () => void;
  /** A consumer's processing load: busy time over its real-time budget for the window just ended (0.7 = 70%). */
  readonly reportLoad: (load: number) => void;
  /** Each call stats poll, read for WebRTC's `qualityLimitationReason` on the local video sender. */
  readonly reportCallStats: (report: RTCStatsReport) => void;
  readonly reportThermal: (state: ThermalState) => void;
};

/** "cpu" when any local video layer is CPU-limited, otherwise the first layer's reason. */
export function qualityLimitationReason(report: RTCStatsReport): string | undefined {
  const reasons: string[] = [];
  report.forEach((stat: Record<string, unknown>) => {
    if (stat.type === "outbound-rtp" && (stat.kind ?? stat.mediaType) === "video" && typeof stat.qualityLimitationReason === "string") reasons.push(stat.qualityLimitationReason);
  });
  return reasons.includes("cpu") ? "cpu" : reasons[0];
}

const TIERS: readonly DeviceTier[] = ["low", "medium", "high"];
const rank = (tier: DeviceTier) => TIERS.indexOf(tier);
const lower = (a: DeviceTier, b: DeviceTier): DeviceTier => (rank(a) <= rank(b) ? a : b);
const stepDown = (tier: DeviceTier): DeviceTier => TIERS[Math.max(0, rank(tier) - 1)] ?? "low";

/** A load above this share of the real-time budget, held for OVERRUN_MS, steps the tier down. */
export const OVERRUN_LOAD = 0.7;
export const OVERRUN_MS = 3_000;
/** After a step down the new engine needs time to settle before its load means anything. */
const SETTLE_MS = 5_000;
const STORAGE_PREFIX = "chalk.device-tier.v1:";

/**
 * Thousands of multiply-adds per millisecond from `runDspProbe`. Measured in Node 26 on an Apple M-series
 * performance core: 670–800; the same machine pinned to its efficiency cores: 160–250.
 */
export const BENCHMARK_HIGH = 450;
export const BENCHMARK_MEDIUM = 120;

export function classifyHints(hints: DeviceHints): DeviceTier {
  const cores = hints.cores ?? 4;
  const memory = hints.memoryGb;
  if (hints.wasmSimd === false) return "low";
  if (cores <= 2 || (memory !== undefined && memory < 2)) return "low";
  if (hints.mobile) return cores >= 6 && (memory === undefined || memory >= 3) ? "medium" : "low";
  if (cores >= 8 && (memory === undefined || memory >= 8)) return "high";
  return "medium";
}

export function classifyBenchmark(opsPerMs: number): DeviceTier {
  if (!(opsPerMs > 0)) return "medium";
  if (opsPerMs >= BENCHMARK_HIGH) return "high";
  return opsPerMs >= BENCHMARK_MEDIUM ? "medium" : "low";
}

type Cached = { readonly opsPerMs?: number; readonly ceiling?: DeviceTier };

function readCache(storage: DeviceTierStorage | undefined, key: string): Cached {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(key) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return {};
    const { opsPerMs, ceiling } = parsed as Record<string, unknown>;
    return { ...(typeof opsPerMs === "number" ? { opsPerMs } : {}), ...(typeof ceiling === "string" && TIERS.includes(ceiling as DeviceTier) ? { ceiling: ceiling as DeviceTier } : {}) };
  } catch {
    return {};
  }
}

export function createDeviceCapability(options: DeviceTierOptions): DeviceCapability {
  const now = options.now ?? (() => Date.now());
  const key = STORAGE_PREFIX + options.appVersion;
  const listeners = new Set<(state: DeviceTierState) => void>();
  const staticTier = classifyHints(options.hints);
  let cached = readCache(options.storage, key);
  let state: DeviceTierState = initialState();
  let overrunSince: number | undefined;
  let cpuLimitedSince: number | undefined;
  let settledAt = 0;
  let thermal: ThermalState = "nominal";

  function initialState(): DeviceTierState {
    let next: DeviceTierState = { tier: staticTier, reason: "static" };
    if (cached.opsPerMs !== undefined) {
      const measured = classifyBenchmark(cached.opsPerMs);
      if (rank(measured) < rank(next.tier)) next = { tier: measured, reason: "benchmark" };
    }
    if (cached.ceiling && rank(cached.ceiling) < rank(next.tier)) next = { tier: cached.ceiling, reason: "overrun" };
    return next;
  }
  function save(next: Cached) {
    cached = next;
    try {
      options.storage?.setItem(key, JSON.stringify(next));
    } catch {
      // Private mode or a full quota: the tier still works for this session.
    }
  }
  function set(next: DeviceTierState) {
    if (next.tier === state.tier) return;
    state = next;
    settledAt = now();
    overrunSince = undefined;
    cpuLimitedSince = undefined;
    for (const listener of listeners) listener(state);
  }
  /** Sustained overruns are a property of this device and version, so later calls start lower. Heat passes. */
  function downgrade(reason: Exclude<DeviceTierReason, "static" | "benchmark">) {
    if (state.tier === "low") return;
    const tier = stepDown(state.tier);
    if (reason !== "thermal") save({ ...cached, ceiling: cached.ceiling ? lower(cached.ceiling, tier) : tier });
    set({ tier, reason });
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    measure() {
      if (cached.opsPerMs !== undefined || !options.benchmark) return;
      let opsPerMs: number;
      try {
        opsPerMs = options.benchmark();
      } catch {
        return;
      }
      save({ ...cached, opsPerMs });
      const measured = classifyBenchmark(opsPerMs);
      if (rank(measured) < rank(state.tier)) set({ tier: measured, reason: "benchmark" });
    },
    reportLoad(load) {
      const at = now();
      if (at - settledAt < SETTLE_MS || !(load > OVERRUN_LOAD)) {
        overrunSince = undefined;
        return;
      }
      overrunSince ??= at;
      if (at - overrunSince >= OVERRUN_MS) downgrade("overrun");
    },
    reportCallStats(report) {
      const at = now();
      if (qualityLimitationReason(report) !== "cpu" || at - settledAt < SETTLE_MS) {
        cpuLimitedSince = undefined;
        return;
      }
      cpuLimitedSince ??= at;
      if (at - cpuLimitedSince >= OVERRUN_MS) downgrade("cpu_limited");
    },
    reportThermal(next) {
      const worse = (next === "serious" || next === "critical") && next !== thermal && !(thermal === "critical" && next === "serious");
      thermal = next;
      if (worse) downgrade("thermal");
    },
  };
}
