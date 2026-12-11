import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runInContext, createContext } from "node:vm";
import { build } from "vite";
import { expect, it } from "vitest";
import { sourceAliases } from "../../vite.aliases";

const root = fileURLToPath(new URL("../..", import.meta.url));
const ENTRY = "\0noise-suppression-worklet-entry";

/** Builds the worklet exactly as the app imports it (`?worker&url` through the app's aliases) and returns the emitted script. */
async function builtWorklet(): Promise<string> {
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    resolve: { alias: sourceAliases },
    plugins: [{ name: "worklet-entry", resolveId: (id) => (id === ENTRY ? id : undefined), load: (id) => (id === ENTRY ? 'export { default } from "@q9labsai/chalk-client/noise-suppression-worklet?worker&url";' : undefined) }],
    build: { write: false, rolldownOptions: { input: ENTRY } },
  });
  type Bundle = { readonly output: readonly { readonly type: string; readonly fileName: string; readonly source?: string | Uint8Array }[] };
  const files = (Array.isArray(output) ? output : [output]).flatMap((result) => (result as Bundle).output);
  const worklet = files.find((file) => file.type === "asset" && /worklet-[\w-]+\.js$/.test(file.fileName));
  if (!worklet?.source) throw new Error(`No worklet asset among ${files.map((file) => file.fileName).join(", ")}`);
  return typeof worklet.source === "string" ? worklet.source : new TextDecoder().decode(worklet.source);
}

type Port = { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
type Processor = { port: Port; process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean };

/**
 * An AudioWorkletGlobalScope as browsers ship it: `sampleRate`, `registerProcessor` and
 * `AudioWorkletProcessor`, and none of `self`, `location`, `URL`, `fetch`, `setTimeout` or `WorkerGlobalScope`.
 */
function audioWorkletScope() {
  const messages: unknown[] = [];
  const processors = new Map<string, new () => Processor>();
  class AudioWorkletProcessor {
    readonly port: Port = { onmessage: null, postMessage: (message) => messages.push(message) };
  }
  const scope = createContext({ sampleRate: 48_000, currentTime: 0, AudioWorkletProcessor, registerProcessor: (name: string, processor: new () => Processor) => processors.set(name, processor) });
  return { scope, messages, processors };
}

it("starts GTCRN in a strict AudioWorkletGlobalScope, with no self, location or URL", async () => {
  const { scope, messages, processors } = audioWorkletScope();
  expect(runInContext("[typeof self, typeof location, typeof URL, typeof fetch, typeof setTimeout]", scope)).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);
  runInContext(await builtWorklet(), scope);
  const Suppressor = processors.get("chalk-noise-suppressor");
  if (!Suppressor) throw new Error(`The worklet registered ${[...processors.keys()].join(", ") || "nothing"}`);
  const processor = new Suppressor();
  const wasm = await readFile(createRequire(import.meta.url).resolve("@sapphi-red/gtcrn-wasm/gtcrn.wasm"));
  processor.port.onmessage?.({ data: { type: "load", wasm: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength), baseUrl: "https://chalk.test/assets/worklet.js" } });
  await expect.poll(() => messages.at(-1), { timeout: 10_000 }).toBeDefined();
  expect(messages).toEqual([{ type: "ready" }]);

  // A second of steady noise: the model must run and take most of it out.
  let seed = 3;
  let inputEnergy = 0;
  let outputEnergy = 0;
  for (let quantum = 0; quantum < 375; quantum++) {
    const input = Float32Array.from({ length: 128 }, () => ((seed = (seed * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32 - 0.5) * 0.1);
    const output = new Float32Array(128);
    expect(processor.process([[input]], [[output]])).toBe(true);
    if (quantum < 125) continue;
    for (let i = 0; i < 128; i++) {
      inputEnergy += input[i]! ** 2;
      outputEnergy += output[i]! ** 2;
    }
  }
  expect(messages.filter((message) => (message as { type: string }).type === "failed")).toEqual([]);
  expect(10 * Math.log10(outputEnergy / inputEnergy)).toBeLessThan(-10);
}, 60_000);
