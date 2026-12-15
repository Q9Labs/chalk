import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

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
