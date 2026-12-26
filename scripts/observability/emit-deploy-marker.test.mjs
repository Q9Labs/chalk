import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationOf, destination, main, parseCommand, releaseRows } from "./emit-deploy-marker.mjs";

const SHA = "f9428dc020e8bd885b3de4bfffb0c218e08fed87";
const NOW = Date.parse("2026-12-24T10:05:00Z");
const ACTIONS = { GITHUB_ACTIONS: "true", GITHUB_SHA: SHA, GITHUB_ACTOR: "deployer", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "Q9Labs/chalk", GITHUB_RUN_ID: "42" };
const ARGS = ["--service", "api", "--service", "sync", "--environment", "production", "--started", String(NOW / 1000 - 300)];

/** Runs the command against an Axiom that gives each path the answer `answers` holds, or success. */
async function run(argv, env = {}, answers = {}) {
  const sent = [];
  const out = [];
  const err = [];
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    sent.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
    const answer = answers[pathname] ?? (() => (pathname === "/v2/annotations" ? Response.json({ id: "ann_1" }, { status: 201 }) : Response.json({ ingested: 2, failed: 0 })));
    return answer();
  };
  const code = await main(argv, { env, fetchImpl, now: NOW, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, sent, out: out.join("\n"), err: err.join("\n") };
}

test("a deploy writes one registry row for each service and one annotation on both datasets", async () => {
  const { code, sent, err } = await run([...ARGS, "--release", "managed-episode-1"], { ...ACTIONS, AXIOM_TOKEN: "secret" });
  assert.equal(code, 0);
  assert.equal(err, "");
  assert.deepEqual(sent.map((one) => one.url).sort(), ["https://api.axiom.co/v1/datasets/chalk-api-prod/ingest", "https://api.axiom.co/v2/annotations"]);
  assert.ok(sent.every((one) => one.authorization === "Bearer secret"));
  const rows = sent.find((one) => one.url.endsWith("/ingest")).body;
  assert.deepEqual(
    rows.map(({ attributes }) => [attributes.name, attributes.module, attributes.env, attributes.release_sha, attributes.release_status, attributes.release_id, attributes.run_url, attributes.actor, attributes.duration_ms]),
    ["api", "sync"].map((service) => ["release.deployed", service, "production", SHA, "succeeded", "managed-episode-1", "https://github.com/Q9Labs/chalk/actions/runs/42", "deployer", 300_000]),
  );
  assert.deepEqual(sent.find((one) => one.url.endsWith("/annotations")).body, {
    type: "production-deploy",
    datasets: ["chalk-api-prod", "chalk-prod-traces"],
    time: "2026-12-24T10:00:00.000Z",
    title: "Deployed api, sync f9428dc0",
    description: "production managed-episode-1 by deployer",
    url: "https://github.com/Q9Labs/chalk/actions/runs/42",
  });
});

test("flags win over the GitHub Actions run, and an empty flag counts as not given", () => {
  const { deploy } = parseCommand([...ARGS, "--commit", "ABCDEF12", "--release", "", "--actor", "someone", "--url", "https://ci.example.test/1", "--status", "rolled_back"], ACTIONS);
  assert.deepEqual(deploy, { services: ["api", "sync"], environment: "production", commit: "abcdef12", release: undefined, status: "rolled_back", started_ms: NOW - 300_000, url: "https://ci.example.test/1", actor: "someone" });
});

test("a failed deploy is an op that ended in error", () => {
  const { deploy } = parseCommand([...ARGS, "--status", "failed"], ACTIONS);
  assert.equal(releaseRows(deploy, NOW)[0].attributes.outcome, "error");
  assert.match(annotationOf(deploy, ["logs"]).title, /^Failed deploy of api, sync/u);
});

test("an annotation without a start names no time", () => {
  const { deploy } = parseCommand(["--service", "web", "--environment", "production"], ACTIONS);
  assert.equal(annotationOf(deploy, ["logs"]).time, undefined);
});

test("the token and dataset come from the OTLP log headers when nothing else names them", () => {
  const env = { OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer%20node-token,X-Axiom-Dataset=chalk-staging" };
  assert.deepEqual(destination(env, "staging"), { token: "node-token", logs: "chalk-staging", traces: undefined });
  assert.deepEqual(destination({ ...env, AXIOM_TOKEN: "deploy-token", AXIOM_LOG_DATASET: "chalk-api-prod" }, "production"), { token: "deploy-token", logs: "chalk-api-prod", traces: "chalk-prod-traces" });
});

test("staging never falls back to the production dataset", async () => {
  const { code, sent, err } = await run(["--service", "sfu", "--environment", "staging", "--commit", SHA], { AXIOM_TOKEN: "t" });
  assert.deepEqual([code, sent.length], [0, 0]);
  assert.match(err, /no log dataset is configured/u);
});

test("a missing token is a warning, and fails only with --strict", async () => {
  const open = await run(ARGS, ACTIONS);
  assert.deepEqual([open.code, open.sent.length], [0, 0]);
  assert.match(open.err, /^::warning title=Deploy marker::no Axiom token/u);
  assert.equal((await run([...ARGS, "--strict"], ACTIONS)).code, 1);
});

test("a refused annotation leaves the row, and the warning carries no response text or token", async () => {
  const answers = { "/v2/annotations": () => new Response("the token secret may not", { status: 403 }) };
  const { code, sent, err } = await run(ARGS, { ...ACTIONS, AXIOM_TOKEN: "secret" }, answers);
  assert.deepEqual([code, sent.length], [0, 2]);
  assert.match(err, /the chart annotation was not written: Axiom answered HTTP 403/u);
  assert.doesNotMatch(err, /secret|release row/u);
  assert.equal((await run([...ARGS, "--strict"], { ...ACTIONS, AXIOM_TOKEN: "secret" }, answers)).code, 1);
});

test("a network failure or a 200 that refused the rows is a warning", async () => {
  const path = "/v1/datasets/chalk-api-prod/ingest";
  for (const answer of [() => Promise.reject(new Error("fetch failed")), () => Response.json({ ingested: 0, failed: 2 })]) {
    const { code, err } = await run(ARGS, { ...ACTIONS, AXIOM_TOKEN: "t" }, { [path]: answer });
    assert.equal(code, 0);
    assert.match(err, /the release row was not written/u);
  }
});

test("damaged OTLP headers are a warning, not a crash", async () => {
  const { code, err } = await run(ARGS, { ...ACTIONS, OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer%2" });
  assert.equal(code, 0);
  assert.match(err, /nothing was written/u);
});

test("--dry-run prints what it would write, needs no token and sends nothing", async () => {
  const { code, sent, out } = await run([...ARGS, "--dry-run"], ACTIONS);
  assert.deepEqual([code, sent.length], [0, 0]);
  const shown = JSON.parse(out);
  assert.equal(shown.dataset, "chalk-api-prod");
  assert.equal(shown.rows.length, 2);
  assert.equal(shown.annotation.type, "production-deploy");
});

test("a wrong command line exits 64 and names the flag", async () => {
  const wrong = [
    [["--service", "db", "--environment", "production"], /--service/u],
    [["--service", "api", "--environment", "nightly"], /--environment/u],
    [[...ARGS, "--status", "maybe"], /--status/u],
    [[...ARGS, "--commit", "master"], /--commit/u],
    [[...ARGS, "--url", "https://ci.example.test/1?token=x"], /--url/u],
    [["--service", "api", "--environment", "production", "--started", "soon"], /--started/u],
    [[...ARGS, "--bogus"], /--bogus/u],
  ];
  for (const [argv, named] of wrong) {
    const { code, sent, err } = await run(argv, { ...ACTIONS, AXIOM_TOKEN: "t" });
    assert.deepEqual([code, sent.length], [64, 0], argv.join(" "));
    assert.match(err, named);
  }
});
