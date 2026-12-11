import { createDeviceCapability, type DeviceCapability, type DeviceHints, type DeviceTierStorage } from "./device-tier";

/** The smallest module that uses a v128 instruction: it validates only where WebAssembly SIMD runs. */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const PROBE_SIZE = 256;
const PROBE_ROUNDS = 64;

type BrowserNavigator = { readonly hardwareConcurrency?: number; readonly deviceMemory?: number; readonly userAgent?: string; readonly maxTouchPoints?: number; readonly userAgentData?: { readonly mobile?: boolean } };

export function browserHints(environment: { readonly navigator?: BrowserNavigator; readonly WebAssembly?: { readonly validate: (bytes: Uint8Array) => boolean } } = globalThis as never): DeviceHints {
  const navigator = environment.navigator;
  const userAgent = navigator?.userAgent ?? "";
  const mobile = navigator?.userAgentData?.mobile ?? (/Android|iPhone|iPod|Mobile/i.test(userAgent) || (/Macintosh/.test(userAgent) && (navigator?.maxTouchPoints ?? 0) > 1));
  let wasmSimd: boolean | undefined;
  try {
    wasmSimd = environment.WebAssembly ? environment.WebAssembly.validate(SIMD_PROBE) : false;
  } catch {
    wasmSimd = undefined;
  }
  return {
    mobile,
    ...(typeof navigator?.hardwareConcurrency === "number" ? { cores: navigator.hardwareConcurrency } : {}),
    ...(typeof navigator?.deviceMemory === "number" ? { memoryGb: navigator.deviceMemory } : {}),
    ...(wasmSimd === undefined ? {} : { wasmSimd }),
  };
}

/**
 * A fixed DSP workload shaped like one frame of a small neural denoiser: multiply-accumulate over a
 * spectrum-sized buffer. It runs until 20 ms have passed and returns multiply-adds per millisecond.
 */
export function runDspProbe(now: () => number = () => performance.now(), budgetMs = 20): number {
  const input = new Float32Array(PROBE_SIZE);
  const weights = new Float32Array(PROBE_SIZE);
  for (let i = 0; i < PROBE_SIZE; i++) {
    input[i] = Math.sin(i * 0.1);
    weights[i] = Math.cos(i * 0.07) * 0.5;
  }
  let sink = 0;
  let operations = 0;
  const start = now();
  let elapsed = 0;
  do {
    for (let round = 0; round < PROBE_ROUNDS; round++) {
      let sum = 0;
      for (let i = 0; i < PROBE_SIZE; i++) sum += input[i]! * weights[(i + round) % PROBE_SIZE]!;
      input[round % PROBE_SIZE] = Math.tanh(sum * 0.001);
      sink += sum;
    }
    operations += PROBE_SIZE * PROBE_ROUNDS;
    elapsed = now() - start;
  } while (elapsed < budgetMs);
  // The sink keeps the loop from being optimised away.
  if (!Number.isFinite(sink)) return 0;
  return operations / 1000 / elapsed;
}

/** "cpu" when any local video layer is CPU-limited, otherwise the first layer's reason. */
export function qualityLimitationReason(report: RTCStatsReport): string | undefined {
  const reasons = outboundVideo(report)
    .map((stat) => stat.qualityLimitationReason)
    .filter((reason): reason is string => typeof reason === "string");
  return reasons.includes("cpu") ? "cpu" : reasons[0];
}

function outboundVideo(report: RTCStatsReport): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  report.forEach((stat: Record<string, unknown>) => {
    if (stat.type === "outbound-rtp" && (stat.kind ?? stat.mediaType) === "video") found.push(stat);
  });
  return found;
}

function browserStorage(): DeviceTierStorage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

let shared: DeviceCapability | undefined;

/** The page's one device capability. Every consumer reads and reports to this instance. */
export function deviceCapability(appVersion = "web"): DeviceCapability {
  shared ??= createDeviceCapability({ hints: browserHints(), storage: browserStorage(), appVersion, benchmark: () => runDspProbe() });
  return shared;
}

/** Replaces the shared instance, for a native platform adapter or a test. */
export function setDeviceCapability(next: DeviceCapability | undefined): void {
  shared = next;
}
