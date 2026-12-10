// Drives netlab.py (a shaped network namespace for one browser) from a proof run. startNetlab starts it under sudo and returns its
// browser launcher, and the run's cleanup stops it, which removes the namespace.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { check } from "./runtime.mjs";
import { engineType } from "./browser-engines.mjs";

const script = fileURLToPath(new URL("./netlab.py", import.meta.url));
const replyTimeoutMs = 15_000;

/**
 * @param {{ resources: { kind: string, dispose: () => Promise<void> }[] }} run
 * @param {{ hostIp: string, seed: number, lab?: number, engine?: string }} options lab picks one of netlab.py's side-by-side labs (0 to 9); engine is the browser it launches
 */
export async function startNetlab(run, { hostIp, seed, lab = 0, engine = "chromium" }) {
  const child = spawn("sudo", ["-n", "python3", script, "--host-ip", hostIp, "--seed", String(seed), "--lab", String(lab), "--browser", engineType(engine).executablePath()], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const reply = async () => {
    const next = await Promise.race([lines.next(), exited.then(() => ({ done: true })), sleep(replyTimeoutMs, { timeout: true }, { ref: false })]);
    check(!next.timeout && !next.done, next.timeout ? "netlab did not answer" : "netlab exited", "netlab");
    const message = JSON.parse(next.value);
    check(message.ok !== false, `netlab: ${message.error}`, "netlab");
    return message;
  };
  const send = async (command) => {
    child.stdin.write(`${JSON.stringify(command)}\n`);
    return reply();
  };
  const close = async () => {
    child.stdin.end();
    await Promise.race([exited, sleep(10_000, undefined, { ref: false })]);
  };
  run.resources.push({ kind: "netlab", dispose: close });
  const { launcher } = await reply();
  return {
    launcher,
    /** @param {{ up?: object, down?: object }} profile */
    shape: (profile) => send({ profile }),
    switchNetwork: () => send({ switch: true }),
    stats: async () => (await send({ stats: true })).stats,
  };
}
