import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ast-grep.mjs");

// Each entry is one file. The ban must catch every way a test can name our own module, in any file, and leave real boundaries alone.
const banned = {
  "plain.test.ts": 'import { vi } from "vitest";\nvi.mock("./own", () => ({}));',
  "import-expression.test.ts": 'import { vi } from "vitest";\nvi.mock(import("./own"), () => ({}));',
  "import-expression-do-mock.test.ts": 'import { vi } from "vitest";\nvi.doMock(import("../own"));',
  "template.test.ts": 'import { vi } from "vitest";\nvi.mock(`./own`, () => ({}));',
  "aliased-vi.test.ts": 'import { vi as v } from "vitest";\nv.doMock("./own", () => ({}));',
  "namespace-vitest.test.ts": 'import * as vitest from "vitest";\nvitest.vi.mock("@chalk/own", () => ({}));',
  "destructured-vi.test.ts": 'import { vi } from "vitest";\nconst { mock } = vi;\nmock("./own", () => ({}));',
  "hoisted.test.ts": 'import { vi } from "vitest";\nvi.hoisted(() => { vi.mock("./own", () => ({})); });',
  "node-test-module.test.mjs": 'import { mock } from "node:test";\nmock.module("./own.mjs", { namedExports: {} });',
  "node-test-alias.test.mjs": 'import { mock as m } from "node:test";\nm.module("../own.mjs", {});',
  "node-test-context.test.mjs": 'import test from "node:test";\ntest("x", (t) => { t.mock.module("./own.mjs", {}); });',
  "module-ts.test.mts": 'import { vi } from "vitest";\nvi.mock("./own.mjs", () => ({}));',
  "common-js.test.cjs": 'jest.mock("./own.cjs");',
  "jsx.test.jsx": 'import { vi } from "vitest";\nvi.mock("./own", () => ({}));',
  "jest.test.js": 'jest.mock("./own");',
  "tests-dir-helper/tests/helper.ts": 'import { vi } from "vitest";\nvi.mock("./own", () => ({}));',
  "setup.setup.ts": 'import { vi } from "vitest";\nvi.mock("./own", () => ({}));',
  "src/mock-own.ts": 'import { vi } from "vitest";\nexport const mockOwn = () => vi.doMock("./own", () => ({}));',
};
const allowed = {
  "package.test.ts": 'import { vi } from "vitest";\nvi.mock("react-native", () => ({}));',
  "package-import-expression.test.ts": 'import { vi } from "vitest";\nvi.mock(import("react-native"), () => ({}));',
  "node-test-package.test.mjs": 'import { mock } from "node:test";\nmock.module("node:fs", {});',
  "method.test.mjs": 'import { mock } from "node:test";\nmock.method(globalThis, "fetch", async () => new Response());',
};
// ast-grep honors these comments and hides the mock call (a trailing blanket one hides itself too), so the script rejects them as text.
const suppressed = {
  "named.test.ts": 'import { vi } from "vitest";\n// ast-grep-ignore: chalk.forbid-own-module-mocks-ts -- reason\nvi.mock("./own", () => ({}));',
  "blanket.test.ts": 'import { vi } from "vitest";\n// ast-grep-ignore\nvi.mock("./own", () => ({}));',
  "trailing-blanket.test.ts": 'import { vi } from "vitest";\nvi.mock("./own", () => ({})); // ast-grep-ignore',
  "multiline-block.test.ts": '/* ast-grep-ignore:\nchalk.forbid-own-module-mocks-ts -- reason */\nimport { vi } from "vitest";\nvi.mock("./own", () => ({}));',
  "url-string-before-block.test.ts": 'import { vi } from "vitest";\nvi.mock("./own", () => ({ default: "https://example.test" })); /* ast-grep-ignore:\nchalk.forbid-own-module-mocks-ts -- reason */',
  "blanket-in-helper.ts": 'import { vi } from "vitest";\nvi.doMock("./own", () => ({})); // ast-grep-ignore -- reason',
};

function scan(files, args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chalk-ast-grep-"));
  try {
    for (const [name, source] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), `${source}\n`);
    }
    return spawnSync(process.execPath, [script, ...args, ...Object.keys(files)], { cwd: root, encoding: "utf8" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function rulesHit(files) {
  const result = scan(files, ["--json=compact"]);
  assert.ok(result.stdout.trim().startsWith("["), result.stderr || result.stdout);
  const hits = new Map(Object.keys(files).map((name) => [name, []]));
  for (const match of JSON.parse(result.stdout)) hits.get(match.file)?.push(match.ruleId);
  return hits;
}

test("a test cannot replace a module of this repository, however it names the mock call or the module, or what file holds the call", () => {
  const missed = [...rulesHit(banned)].filter(([, ruleIds]) => !ruleIds.some((id) => id.startsWith("chalk.forbid-own-module-mocks-"))).map(([name]) => name);
  assert.deepEqual(missed, []);
});

test("mocking a package or a global, and node:test mock.method, stay allowed", () => {
  for (const [name, ruleIds] of rulesHit(allowed)) assert.deepEqual(ruleIds, [], name);
});

test("the own-module mock ban cannot be switched off with an ast-grep-ignore comment", () => {
  for (const [name, source] of Object.entries(suppressed)) {
    const result = scan({ [name]: source }, []);
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /Name the rule you suppress/u, name);
  }
});

test("a suppression that names another rule is still allowed", () => {
  const result = scan({ "other.ts": "// ast-grep-ignore: chalk.forbid-console-in-app-code -- reason\nconsole.log(1);" }, []);
  assert.doesNotMatch(result.stderr, /Name the rule you suppress/u);
});

const tile = "sdks/typescript/react/src/components/participant-tile";
const tileBanned = {
  "getImageData.ts": "export const read = (context: CanvasRenderingContext2D) => context.getImageData(0, 0, 1, 1);",
  "getBoundingClientRect.ts": "export const read = (element: HTMLElement) => element.getBoundingClientRect();",
  "offsetWidth.ts": "export const read = (element: HTMLElement) => element.offsetWidth;",
  "offsetHeight.ts": "export const read = (element: HTMLElement) => element.offsetHeight;",
  "setInterval.ts": "export const poll = () => setInterval(() => undefined, 100);",
  "window-setInterval.ts": "export const poll = () => window.setInterval(() => undefined, 100);",
  "optional-getBoundingClientRect.ts": "export const read = (element?: HTMLElement) => element?.getBoundingClientRect();",
  "optional-offsetWidth.ts": "export const read = (element?: HTMLElement) => element?.offsetWidth;",
};

test("a participant tile cannot read pixels, force layout or poll on a timer", () => {
  const files = Object.fromEntries(Object.entries(tileBanned).map(([name, source]) => [`${tile}/${name}`, source]));
  const missed = [...rulesHit(files)].filter(([, ruleIds]) => !ruleIds.some((id) => id.startsWith("chalk.forbid-tile-render-work-"))).map(([name]) => name);
  assert.deepEqual(missed, []);
});

test("the same calls stay allowed outside the participant tile, in its tests and behind a named suppression", () => {
  const files = {
    "sdks/typescript/react/src/components/other/measure.ts": tileBanned["getBoundingClientRect.ts"],
    [`${tile}/measure.test.ts`]: tileBanned["getBoundingClientRect.ts"],
    [`${tile}/justified.ts`]: `// ast-grep-ignore: chalk.forbid-tile-render-work-ts -- reason\n${tileBanned["getBoundingClientRect.ts"]}`,
  };
  for (const [name, ruleIds] of rulesHit(files)) assert.deepEqual(ruleIds, [], name);
});

// The first is the access manager before #2097, where a clock 281 s slow renewed after the server had closed the call.
const deviceClockExpiry = {
  "sdks/typescript/client/src/effect-clock.ts": "export const f = Effect.gen(function* () { const now = yield* Clock.currentTimeMillis; return until(now); });\nconst until = (now: number) => expiresAt(access.sync.expiresAt) - now - 60_000;",
  "sdks/typescript/client/src/lapsed.ts": "export const lapsed = (credential: Credential) => credential.expiresAt <= Date.now();",
  "sdks/typescript/client/src/reversed.ts": "export const live = (credential: Credential) => Date.now() < credential.expiresAt;",
  "apps/web/src/lib/wire.ts": "export const live = (grant: Grant) => Date.parse(grant.media.expires_at) > Date.now();",
  "apps/web/src/lib/date.tsx": "export const lapsed = (expiry: Date) => expiry < new Date();",
};

test("a server expiry cannot be read against the device clock", () => {
  const missed = [...rulesHit(deviceClockExpiry)].filter(([, ruleIds]) => !ruleIds.some((id) => id.startsWith("chalk.no-wall-clock-expiry-"))).map(([name]) => name);
  assert.deepEqual(missed, []);
});

test("an expiry on the server's or the monotonic clock, and any in a test or on a server, stay allowed", () => {
  const files = {
    "sdks/typescript/client/src/server-clock.ts": "export const live = (mark: Mark, serverNowMs: number) => mark.expires_at_ms > serverNowMs;",
    "apps/web/src/lib/monotonic.ts": "export const left = (expiresAt: number) => expiresAt - performance.now();",
    "apps/web/src/lib/elapsed.ts": "export const elapsed = (startedAt: number) => Date.now() - startedAt;",
    "apps/web/src/lib/lapsed.test.ts": deviceClockExpiry["sdks/typescript/client/src/lapsed.ts"],
    "apps/web/server/lapsed.ts": deviceClockExpiry["sdks/typescript/client/src/lapsed.ts"],
  };
  for (const [name, ruleIds] of rulesHit(files)) assert.deepEqual(ruleIds, [], name);
});

const effectIn = (body, head = 'import { useEffect } from "react";') => `${head}\nexport function useProbe(value: string) {\n  ${body}\n}`;

test("an SDK effect that only sets state or calls fetch is flagged, however useEffect is named", () => {
  const files = {
    "derived.ts": effectIn("useEffect(() => { setLabel(value.trim()); }, [value]);"),
    "expression-body.tsx": effectIn("useEffect(() => setLabel(value), [value]);"),
    "conditional.ts": effectIn("useEffect(() => { if (value) setLabel(value); else setLabel(null); }, [value]);"),
    "previous-value.ts": effectIn("useEffect(() => { previous.current = value; setLabel(value); }, [value]);"),
    "namespace.ts": effectIn("React.useEffect(() => { setLabel(value); }, [value]);", 'import * as React from "react";'),
    "alias.ts": effectIn("run(() => { setLabel(value); }, [value]);", 'import { useEffect as run } from "react";'),
    "fetch.ts": effectIn("useEffect(() => { void fetch(value).then((response) => setLabel(response.status)); }, [value]);"),
    "window-fetch.ts": effectIn("useEffect(() => { const load = async () => { await window.fetch(value); }; void load(); }, [value]);"),
  };
  const placed = Object.fromEntries(Object.entries(files).map(([name, source]) => [`sdks/typescript/react/src/${name}`, source]));
  const missed = [...rulesHit(placed)].filter(([, ruleIds]) => !ruleIds.some((id) => id.startsWith("chalk.forbid-sdk-use-effect-"))).map(([name]) => name);
  assert.deepEqual(missed, []);
});

test("an SDK effect that works on the DOM, a timer, a subscription or a resource needs no waiver", () => {
  const files = {
    "dom.ts": effectIn("useEffect(() => { input.current?.focus(); }, [value]);"),
    "dom-write.ts": effectIn("useEffect(() => { input.current.scrollTop = 0; setLabel(value); }, [value]);"),
    "title.ts": effectIn("useEffect(() => { document.title = value; setLabel(value); }, [value]);"),
    "timer.ts": effectIn("useEffect(() => { const timer = setTimeout(() => setLabel(value), 50); return () => clearTimeout(timer); }, [value]);"),
    "reset-and-timer.ts": effectIn("useEffect(() => { setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [value]);"),
    "subscription.ts": effectIn("useEffect(() => client.subscribe(() => setLabel(client.label())), [value]);"),
    "cleanup.ts": effectIn("useEffect(() => () => { setVisible(value, null); }, [value]);"),
    "callback.ts": effectIn("useEffect(() => { onChange(value); }, [value]);"),
  };
  const placed = Object.fromEntries(Object.entries(files).map(([name, source]) => [`sdks/typescript/react/src/${name}`, source]));
  for (const [name, ruleIds] of rulesHit(placed)) assert.deepEqual(ruleIds, [], name);
});
