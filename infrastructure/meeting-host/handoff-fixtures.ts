import type { StdioOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

export const handoff = new URL("./handoff/", import.meta.url).pathname;

// The commands of a committed SSM Run Command script, as the one shell script SSM runs.
export const script = (name: string) => (JSON.parse(readFileSync(join(handoff, `${name}.json`), "utf8")) as { commands: string[] }).commands.join("\n");

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// A temporary directory removed when the test file finishes.
export const temporary = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
};

// These tests drive the Linux host scripts through sh with stub commands on PATH, which Windows cannot run faithfully.
const linuxOnly = process.platform === "win32" && "the handoff scripts run only on Linux hosts, through sh with stub commands";
export const hostTest = (name: string, body: () => void | Promise<void>) => test(name, { skip: linuxOnly }, body);

// Every child process gets no stdin and a deadline, so a stub that misbehaves fails the test instead of hanging the run.
export const bounded: { timeout: number; stdio: StdioOptions } = { timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] };
