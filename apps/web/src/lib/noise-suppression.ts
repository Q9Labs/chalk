import { configureNoiseSuppression } from "@q9labsai/chalk-client";
// Both URLs are content-hashed build assets, fetched only when a microphone starts with suppression on.
import workletUrl from "@q9labsai/chalk-client/noise-suppression-worklet?worker&url";
import gtcrnWasmUrl from "@sapphi-red/gtcrn-wasm/gtcrn.wasm?url";

configureNoiseSuppression({ workletUrl, gtcrnWasmUrl });
