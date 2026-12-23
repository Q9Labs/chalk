import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { DAILY_CHECK_CRON } from "./daily-check.ts";
import worker, { type Env } from "./index.ts";

const env: Env = { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x", API_BASE_URL: "https://api.example", SYNC_BASE_URL: "https://sync.example", DAILY_CHECK_GITHUB_TOKEN: "token" };
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

/** Runs one cron tick; GitHub gives these answers in order, everything else is healthy. */
async function tick(cron: string, answers: readonly number[], environment = env) {
  const dispatches: { url: string; body: unknown }[] = [];
  const messages: string[] = [];
  const left = [...answers];
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.startsWith("https://discord.com/")) messages.push(body.content);
    if (!url.startsWith("https://api.github.com/")) return new Response(null, { status: 200 });
    dispatches.push({ url, body });
    return new Response(null, { status: left.shift() ?? 500 });
  }) as typeof fetch;
  await worker.scheduled({ cron, scheduledTime: 0 }, environment);
  return { dispatches, messages };
}

test("the daily tick starts the production check on master once and says nothing", async () => {
  const { dispatches, messages } = await tick(DAILY_CHECK_CRON, [204]);
  assert.deepEqual(dispatches, [{ url: "https://api.github.com/repos/Q9Labs/chalk/actions/workflows/daily-production-check.yml/dispatches", body: { ref: "master" } }]);
  assert.deepEqual(messages, []);
});

test("the five-minute tick never starts it", async () => {
  assert.deepEqual((await tick("*/5 * * * *", [204])).dispatches, []);
});

test("a check that did not start is said on Discord", async () => {
  const refused = await tick(DAILY_CHECK_CRON, [401]);
  assert.equal(refused.dispatches.length, 1);
  assert.match(refused.messages.join(), /did not start: GitHub answered HTTP 401/);
  const { DAILY_CHECK_GITHUB_TOKEN: _token, ...withoutToken } = env;
  assert.match((await tick(DAILY_CHECK_CRON, [], withoutToken)).messages.join(), /DAILY_CHECK_GITHUB_TOKEN is not set/);
});

test("production has the daily cron, Nightly does not, and the workflow it starts exists", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.ok(read("../wrangler.toml").includes(`"${DAILY_CHECK_CRON}"`));
  assert.ok(!read("../wrangler.nightly.toml").includes(DAILY_CHECK_CRON));
  assert.match(read("../../../.github/workflows/daily-production-check.yml"), /workflow_dispatch:/);
});
