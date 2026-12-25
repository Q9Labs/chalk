import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { takesTurns, ticketsAhead } from "./turns.mjs";

const ticket = (time, pid) => `${String(time).padStart(15, "0")}-${pid}`;

function temporaryDirectory(context) {
  const directory = mkdtempSync(path.join(tmpdir(), "gate-turns-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const exited = (child) => new Promise((resolve) => child.on("close", resolve));

test("a gate waits for older live gates only, and clears the tickets of dead and very old ones", async (context) => {
  const directory = temporaryDirectory(context);
  const dead = spawn(process.execPath, ["-e", ""]);
  await exited(dead);
  const names = { dead: ticket(1, dead.pid), old: ticket(2, process.ppid), live: ticket(3, process.ppid), mine: ticket(4, process.pid), later: ticket(5, process.ppid) };
  for (const name of Object.values(names)) writeFileSync(path.join(directory, name), "");
  const threeHoursAgo = Date.now() / 1000 - 3 * 60 * 60;
  utimesSync(path.join(directory, names.old), threeHoursAgo, threeHoursAgo);
  assert.deepEqual(ticketsAhead(directory, names.mine), [process.ppid]);
  assert.deepEqual(readdirSync(directory).sort(), [names.live, names.mine, names.later]);
});

test("three gates started together never overlap, one that is killed frees its turn, and no ticket is left", async (context) => {
  const directory = temporaryDirectory(context);
  const log = path.join(directory, "log.txt");
  const script = `
    import { appendFileSync } from "node:fs";
    import { waitForTurn } from ${JSON.stringify(new URL("./turns.mjs", import.meta.url).href)};
    waitForTurn({ directory: ${JSON.stringify(directory)}, pollMs: 20, log: () => {} });
    appendFileSync(${JSON.stringify(log)}, "start " + process.pid + "\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, process.argv[1] === "hang" ? 60000 : 150);
    appendFileSync(${JSON.stringify(log)}, "end " + process.pid + "\\n");
  `;
  const start = (mode) => spawn(process.execPath, ["--input-type=module", "-e", script, mode], { stdio: "inherit" });
  const read = () => {
    try {
      return readFileSync(log, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const hung = start("hang");
  while (read().length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
  const others = [start("work"), start("work"), start("work")];
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(read(), [`start ${hung.pid}`], "nothing starts while the first gate runs");
  hung.kill("SIGKILL");
  assert.deepEqual(await Promise.all(others.map(exited)), [0, 0, 0]);
  const lines = read().slice(1);
  assert.equal(lines.length, 6);
  for (let index = 0; index < lines.length; index += 2) assert.equal(lines[index].replace("start", "end"), lines[index + 1], lines.join(", "));
  assert.deepEqual(readdirSync(directory), ["log.txt"]);
});

test("a waiting gate stops when the command that started it is stopped", { skip: process.platform === "win32" }, async (context) => {
  const directory = temporaryDirectory(context);
  writeFileSync(path.join(directory, ticket(1, process.pid)), "");
  const waiter = `import { waitForTurn } from ${JSON.stringify(new URL("./turns.mjs", import.meta.url).href)}; waitForTurn({ directory: ${JSON.stringify(directory)}, pollMs: 20, log: () => {} });`;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `import { spawn } from "node:child_process"; spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(waiter)}], { stdio: "ignore" }); setInterval(() => {}, 1000);`]);
  const waiting = () => readdirSync(directory).length;
  while (waiting() < 2) await new Promise((resolve) => setTimeout(resolve, 20));
  parent.kill("SIGKILL");
  for (let tries = 0; waiting() > 1 && tries < 150; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(readdirSync(directory), [ticket(1, process.pid)]);
});

test("CI, a gate inside a gate, named lanes and an explicit off all start at once", () => {
  assert.equal(takesTurns(["--files", "a.ts"], {}), true);
  assert.equal(takesTurns(["--full"], {}), true);
  assert.equal(takesTurns(["--lane", "types"], {}), false);
  assert.equal(takesTurns(["--full"], { CI: "true" }), false);
  for (const value of ["held", "off"]) assert.equal(takesTurns(["--full"], { CHALK_GATE_TURNS: value }), false);
});
