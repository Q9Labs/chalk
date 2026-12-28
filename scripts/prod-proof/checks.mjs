import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
export async function command(program, args, options = {}) {
  try {
    const result = await execute(program, args, {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      ...options,
    });
    return result.stdout;
  } catch (error) {
    // CLI errors can contain decrypted output or secret arguments. Never echo them.
    throw new Error(`${program} failed (exit ${error.code ?? "unknown"})`);
  }
}
export class ProofError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}
export function check(condition, message, reason = "evidence-assertion") {
  if (!condition) throw new ProofError(reason, message);
}
// The message of a failed measured check goes to the public log, so it may hold counts, durations and fixed codes, and never free text from a service.
export function measured(condition, message) {
  if (condition) return;
  const error = new ProofError("evidence-assertion", message);
  error.measured = true;
  throw error;
}
