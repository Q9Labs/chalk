import { describe, expect, it } from "vitest";
import { classifyBenchmark, classifyHints, createDeviceCapability, qualityLimitationReason, type DeviceTierOptions, type DeviceTierState, type DeviceTierStorage } from "./device-tier";
import { browserHints, runDspProbe } from "./web";

const report = (...stats: Record<string, unknown>[]) => new Map(stats.map((stat, index) => [String(index), stat])) as unknown as RTCStatsReport;

function memoryStorage(initial: Record<string, string> = {}): DeviceTierStorage & { readonly values: Record<string, string> } {
  const values = { ...initial };
  return { values, getItem: (key) => values[key] ?? null, setItem: (key, value) => void (values[key] = value) };
}

function harness(options: Partial<DeviceTierOptions> = {}) {
  let time = 0;
  const changes: DeviceTierState[] = [];
  const capability = createDeviceCapability({ hints: { cores: 10, memoryGb: 16, mobile: false, wasmSimd: true }, appVersion: "1", now: () => time, ...options });
  capability.subscribe((state) => changes.push(state));
  return {
    capability,
    changes,
    advance(ms: number) {
      time += ms;
    },
    /** Reports one load sample every 500 ms for `ms`. */
    load(value: number, ms: number) {
      for (let elapsed = 0; elapsed <= ms; elapsed += 500) {
        capability.reportLoad(value);
        time += 500;
      }
    },
  };
}

describe("static hints", () => {
  it.each([
    [{ cores: 10, memoryGb: 16, mobile: false }, "high"],
    [{ cores: 8, mobile: false }, "high"],
    [{ cores: 8, memoryGb: 4, mobile: false }, "medium"],
    [{ cores: 4, memoryGb: 8, mobile: false }, "medium"],
    [{ cores: 2, memoryGb: 8, mobile: false }, "low"],
    [{ cores: 8, memoryGb: 8, mobile: true }, "medium"],
    [{ cores: 8, memoryGb: 2, mobile: true }, "low"],
    [{ cores: 4, memoryGb: 4, mobile: true }, "low"],
    [{ cores: 16, memoryGb: 32, mobile: false, wasmSimd: false }, "low"],
  ] as const)("calls %o %s", (hints, tier) => {
    expect(classifyHints(hints)).toBe(tier);
  });

  it("reads a phone, an iPad posing as a Mac, and a missing deviceMemory from the browser", () => {
    const simd = { validate: () => true };
    expect(browserHints({ navigator: { hardwareConcurrency: 8, userAgent: "Mozilla/5.0 (Linux; Android 14; SM-A146B) Mobile Safari/537.36" }, WebAssembly: simd })).toEqual({ mobile: true, cores: 8, wasmSimd: true });
    expect(browserHints({ navigator: { hardwareConcurrency: 8, maxTouchPoints: 5, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }, WebAssembly: simd }).mobile).toBe(true);
    expect(browserHints({ navigator: { hardwareConcurrency: 12, deviceMemory: 8, userAgent: "Mozilla/5.0 (Macintosh)" } })).toEqual({ mobile: false, cores: 12, memoryGb: 8, wasmSimd: false });
  });

  it("detects WebAssembly SIMD with the real validator in this runtime", () => {
    expect(browserHints({ navigator: {}, WebAssembly }).wasmSimd).toBe(true);
  });
});

describe("cached micro-benchmark", () => {
  it("caps an eight-core phone-class device that benchmarks slowly, and never raises a tier", () => {
    expect(classifyBenchmark(60)).toBe("low");
    expect(classifyBenchmark(200)).toBe("medium");
    expect(classifyBenchmark(700)).toBe("high");
    const slow = harness({ benchmark: () => 60 });
    slow.capability.measure();
    expect(slow.capability.getState()).toEqual({ tier: "low", reason: "benchmark" });
    const fast = harness({ hints: { cores: 4, mobile: false }, benchmark: () => 2_000 });
    fast.capability.measure();
    expect(fast.capability.getState()).toEqual({ tier: "medium", reason: "static" });
  });

  it("runs once per app version and reads the stored result at start-up", () => {
    const storage = memoryStorage();
    let runs = 0;
    const benchmark = () => (runs++, 200);
    const first = harness({ storage, benchmark });
    first.capability.measure();
    first.capability.measure();
    expect(runs).toBe(1);
    const again = harness({ storage, benchmark });
    expect(again.capability.getState()).toEqual({ tier: "medium", reason: "benchmark" });
    again.capability.measure();
    expect(runs).toBe(1);
    harness({ storage, benchmark, appVersion: "2" }).capability.measure();
    expect(runs).toBe(2);
  });

  it("ignores unreadable storage and a benchmark that throws", () => {
    const broken: DeviceTierStorage = {
      getItem: () => "{not json",
      setItem: () => {
        throw new Error("quota");
      },
    };
    const capability = createDeviceCapability({ hints: { cores: 8, mobile: false }, storage: broken, appVersion: "1", benchmark: () => 50 });
    capability.measure();
    expect(capability.getState().tier).toBe("low");
    const throwing = createDeviceCapability({
      hints: { cores: 8, mobile: false },
      appVersion: "1",
      benchmark: () => {
        throw new Error("no timer");
      },
    });
    throwing.measure();
    expect(throwing.getState().tier).toBe("high");
  });

  it("measures a real probe in a bounded time", () => {
    let clock = 0;
    const opsPerMs = runDspProbe(() => (clock += 1), 20);
    expect(opsPerMs).toBeGreaterThan(0);
    const started = performance.now();
    expect(runDspProbe()).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("live downgrade watchdog", () => {
  it("steps down one tier after a 3 s overrun above 70%, then lets the new engine settle before the next", () => {
    const { capability, changes, advance, load } = harness();
    advance(10_000);
    load(0.9, 2_000);
    expect(capability.getState().tier).toBe("high");
    load(0.9, 1_500);
    expect(changes).toEqual([{ tier: "medium", reason: "overrun" }]);
    load(0.95, 4_000);
    expect(capability.getState().tier).toBe("medium");
    load(0.95, 3_500);
    expect(changes.map((change) => change.tier)).toEqual(["medium", "low"]);
    load(1, 20_000);
    expect(changes).toHaveLength(2);
  });

  it("restarts the count when the load dips, so short spikes never downgrade", () => {
    const { capability, advance, load } = harness();
    advance(10_000);
    for (let i = 0; i < 10; i++) {
      load(0.9, 2_000);
      load(0.3, 0);
    }
    expect(capability.getState().tier).toBe("high");
  });

  it("downgrades on a sustained WebRTC cpu quality limitation and ignores bandwidth limits", () => {
    const { capability, advance } = harness();
    advance(10_000);
    for (let i = 0; i < 10; i++) {
      capability.reportCallStats(report({ type: "outbound-rtp", kind: "video", qualityLimitationReason: "bandwidth" }));
      advance(1_000);
    }
    expect(capability.getState().tier).toBe("high");
    for (let i = 0; i < 4; i++) {
      capability.reportCallStats(report({ type: "outbound-rtp", kind: "video", qualityLimitationReason: "cpu" }));
      advance(1_000);
    }
    expect(capability.getState()).toEqual({ tier: "medium", reason: "cpu_limited" });
  });

  it("downgrades once per worsening thermal state", () => {
    const { capability, changes } = harness();
    capability.reportThermal("fair");
    capability.reportThermal("serious");
    capability.reportThermal("serious");
    expect(changes).toEqual([{ tier: "medium", reason: "thermal" }]);
    capability.reportThermal("critical");
    capability.reportThermal("serious");
    expect(changes.map((change) => change.tier)).toEqual(["medium", "low"]);
  });

  it("remembers an overrun ceiling for the next call on this version, but not heat", () => {
    const storage = memoryStorage();
    const first = harness({ storage });
    first.advance(10_000);
    first.load(0.9, 3_500);
    expect(harness({ storage }).capability.getState()).toEqual({ tier: "medium", reason: "overrun" });
    expect(harness({ storage, appVersion: "2" }).capability.getState().tier).toBe("high");
    const hot = memoryStorage();
    harness({ storage: hot }).capability.reportThermal("critical");
    expect(harness({ storage: hot }).capability.getState().tier).toBe("high");
  });

  it("stops notifying a listener that unsubscribed", () => {
    const capability = createDeviceCapability({ hints: { cores: 8, mobile: false }, appVersion: "1" });
    const seen: string[] = [];
    const stop = capability.subscribe((state) => seen.push(state.tier));
    capability.reportThermal("serious");
    stop();
    capability.reportThermal("critical");
    expect(seen).toEqual(["medium"]);
  });
});

describe("the WebRTC quality limitation the watchdog reads", () => {
  it("says cpu when any local video layer is CPU-limited, and nothing when no video is sent", () => {
    expect(qualityLimitationReason(report({ type: "outbound-rtp", kind: "video", qualityLimitationReason: "bandwidth" }, { type: "outbound-rtp", kind: "video", qualityLimitationReason: "cpu" }))).toBe("cpu");
    expect(qualityLimitationReason(report({ type: "outbound-rtp", kind: "video", qualityLimitationReason: "none" }, { type: "outbound-rtp", kind: "audio" }))).toBe("none");
    expect(qualityLimitationReason(report({ type: "outbound-rtp", kind: "audio" }))).toBeUndefined();
  });
});
