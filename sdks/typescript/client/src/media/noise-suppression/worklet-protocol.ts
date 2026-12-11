export const NOISE_SUPPRESSOR_PROCESSOR = "chalk-noise-suppressor";

/** Main thread to worklet. */
export type WorkletCommand = { readonly type: "load"; readonly wasm: ArrayBuffer; readonly baseUrl: string } | { readonly type: "enabled"; readonly enabled: boolean };
/** Worklet to main thread. `load` is engine time over real time for the last half second. */
export type WorkletEvent = { readonly type: "ready" } | { readonly type: "load"; readonly load: number } | { readonly type: "failed"; readonly message: string };
