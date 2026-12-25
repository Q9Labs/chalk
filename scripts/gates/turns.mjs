// Turn-taking for full local gates. Several agents often work on one Mac, and each gate already uses the workers the whole
// machine can hold, so two at once only slow each other down. A gate takes a ticket and starts when every older one is done.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// A process id can be reused, so a ticket this old no longer counts even when its id is alive.
const staleAfterMs = 2 * 60 * 60 * 1000;
const isTicket = (name) => /^\d{15}-\d+$/u.test(name);

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function isLive(directory, name, now) {
  if (!isAlive(Number(name.split("-")[1]))) return false;
  const file = statSync(path.join(directory, name), { throwIfNoEntry: false });
  return file !== undefined && now - file.mtimeMs < staleAfterMs;
}

/** The process ids ahead of a ticket. Tickets of finished or killed gates are removed on the way. */
export function ticketsAhead(directory, ticket, now = Date.now()) {
  const ahead = [];
  for (const name of readdirSync(directory).filter(isTicket).sort()) {
    if (name === ticket) break;
    if (isLive(directory, name, now)) ahead.push(Number(name.split("-")[1]));
    else rmSync(path.join(directory, name), { force: true });
  }
  return ahead;
}

/** Whether this gate waits: never in CI, for a gate started by a gate, for named lanes, or when CHALK_GATE_TURNS=off. */
export function takesTurns(args, environment = process.env) {
  if (environment.CI || environment.CHALK_GATE_TURNS) return false;
  return !args.some((argument) => argument === "--lane" || argument.startsWith("--lane="));
}

/** Blocks until every older gate on this machine has finished. The ticket goes away when this process exits. */
export function waitForTurn({ directory = path.join(tmpdir(), "chalk-gate-turns"), pollMs = 1000, log = console.log } = {}) {
  mkdirSync(directory, { recursive: true });
  const ticket = `${String(Date.now()).padStart(15, "0")}-${process.pid}`;
  writeFileSync(path.join(directory, ticket), "");
  process.on("exit", () => rmSync(path.join(directory, ticket), { force: true }));
  const started = Date.now();
  const parent = process.ppid;
  let shown = "";
  for (let ahead = ticketsAhead(directory, ticket); ahead.length > 0; ahead = ticketsAhead(directory, ticket)) {
    const line = `Waiting for ${ahead.length} other gate(s) on this machine to finish (process ${ahead.join(", ")}). To start now, stop this and run it again with CHALK_GATE_TURNS=off.`;
    if (line !== shown) log(line);
    shown = line;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
    // Whoever asked for this gate was stopped while it waited, so nobody would read the result.
    if (process.ppid !== parent) process.exit(1);
  }
  if (shown) log(`Starting after a wait of ${Math.round((Date.now() - started) / 1000)} seconds.`);
}
