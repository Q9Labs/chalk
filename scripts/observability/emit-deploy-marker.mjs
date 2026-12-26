#!/usr/bin/env node
// @ts-check
/**
 * Marks a finished deploy in Axiom: one registry `release.deployed` row for each service in the log dataset, which `pnpm diagnose`
 * reads, and one annotation, which draws the deploy as a line on the charts of the log and trace datasets.
 *
 * It never blocks a deploy: a missing token or a refused write is a warning and exit 0, unless `--strict` asks for exit 1. Only a
 * wrong command line exits 64, so a caller inside a deploy still guards the call. Warnings carry a status, never a response body or
 * a credential.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const EVENT = "release.deployed";
const AXIOM_URL = "https://api.axiom.co";
const TIMEOUT_MS = 10_000;

const generated = (/** @type {string} */ name) => JSON.parse(readFileSync(new URL(`../../observability/generated/${name}`, import.meta.url), "utf8"));
const registry = generated("registry.json");
const axiomSchema = generated("axiom-fields.json");
/** @type {string[]} */
const SERVICES = registry.events.find((/** @type {{ name: string }} */ event) => event.name === EVENT).modules;
/** @type {string[]} */
const STATUSES = registry.fields.find((/** @type {{ name: string }} */ field) => field.name === "release_status").values;
const ENVIRONMENTS = ["production", "staging"];

const USAGE = `usage: emit-deploy-marker --service ${SERVICES.join("|")} [--service ...] --environment ${ENVIRONMENTS.join("|")} [--commit <sha>] [--release <id>]
  [--status ${STATUSES.join("|")}] [--started <epoch seconds>] [--url <run url>] [--actor <name>] [--dry-run] [--strict]
--commit, --url and --actor default to the GitHub Actions run; --status defaults to succeeded.
--started is when the deploy began, so a call it cut before it finished is still placed after its start.
environment:
  AXIOM_TOKEN                         may ingest into the log dataset and create annotations
  OTEL_EXPORTER_OTLP_LOGS_HEADERS     read for the token and dataset that are not set otherwise
  AXIOM_LOG_DATASET, CHALK_LOG_DATASET, CHALK_TRACE_DATASET   the datasets; production defaults to the registry's`;

/**
 * @typedef {{ services: string[], environment: string, commit: string, release?: string, status: string, started_ms?: number, url?: string, actor?: string }} Deploy
 * @typedef {{ deploy: Deploy, dryRun: boolean, strict: boolean }} Command
 */

/** What the GitHub Actions run says about the deploy it is part of. @param {NodeJS.ProcessEnv} env */
function fromActions({ GITHUB_SHA: commit, GITHUB_ACTOR: actor, GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run }) {
  return { commit, actor, ...(run && { url: `${server}/${repository}/actions/runs/${run}` }) };
}

const optional = (/** @type {RegExp} */ shape, /** @type {string | undefined} */ value) => value === undefined || shape.test(value);
/**
 * What each flag must be. Every value is one of a list or has a bounded shape, so no free text and no URL query reaches a row.
 * @type {[string, (deploy: Deploy) => boolean, string][]}
 */
const CHECKS = [
  ["service", ({ services }) => services.length > 0 && services.every((service) => SERVICES.includes(service)), `one of ${SERVICES.join(", ")}`],
  ["environment", ({ environment }) => ENVIRONMENTS.includes(environment), ENVIRONMENTS.join(" or ")],
  ["status", ({ status }) => STATUSES.includes(status), `one of ${STATUSES.join(", ")}`],
  ["started", ({ started_ms }) => optional(/^[1-9]\d*$/u, started_ms?.toString()), "epoch seconds"],
  ["commit", ({ commit }) => /^[0-9a-f]{7,40}$/u.test(commit), "a commit SHA"],
  ["release", ({ release }) => optional(/^[\w.:-]{1,128}$/u, release), "a release id"],
  ["url", ({ url }) => optional(/^https:\/\/[\w.:/-]{1,200}$/u, url), "an https URL without a query"],
  ["actor", ({ actor }) => optional(/^[\w.-]{1,64}(\[bot\])?$/u, actor), "a login"],
];

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Command}
 */
export function parseCommand(argv, env) {
  const text = /** @type {const} */ ({ type: "string" });
  const flag = /** @type {const} */ ({ type: "boolean", default: false });
  const { values } = parseArgs({ args: argv, options: { service: { type: "string", multiple: true, default: [] }, environment: text, commit: text, release: text, status: text, started: text, url: text, actor: text, "dry-run": flag, strict: flag } });
  // An empty flag is a value the caller did not have, such as the release id of a job that was skipped.
  const given = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
  const { service, started, environment = "", commit = "", release, status, url, actor } = /** @type {Record<string, any>} */ ({ status: "succeeded", ...fromActions(env), ...given });
  /** @type {Deploy} */
  const deploy = { services: [...new Set(/** @type {string[]} */ (service))], environment, commit: commit.toLowerCase(), release, status, started_ms: started && Number(started) * 1000, url, actor };
  const wrong = CHECKS.find(([, passes]) => !passes(deploy));
  if (wrong) throw new TypeError(`--${wrong[0]} must be ${wrong[2]}`);
  return { deploy, dryRun: values["dry-run"], strict: values.strict };
}

/** The headers of an OTEL_EXPORTER_OTLP_*_HEADERS value: comma-separated pairs with percent-encoded values. @param {string} [value] @returns {Record<string, string>} */
function otlpHeaders(value = "") {
  const pairs = value.split(",").filter((pair) => pair.includes("="));
  return Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf("=")).trim().toLowerCase(), decodeURIComponent(pair.slice(pair.indexOf("=") + 1).trim())]));
}

/**
 * Where the marker goes. Only production has a dataset to fall back on, the registry's, and only that one is known to have the
 * registry's trace dataset beside it: Axiom refuses a whole annotation that names a dataset it does not have.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} environment
 */
export function destination(env, environment) {
  const headers = otlpHeaders(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS);
  const first = (/** @type {(string | undefined)[]} */ ...values) => values.find(Boolean);
  const registered = (/** @type {string} */ dataset, /** @type {boolean} */ applies) => (applies ? dataset : undefined);
  const logs = first(env.AXIOM_LOG_DATASET, env.CHALK_LOG_DATASET, headers["x-axiom-dataset"], registered(axiomSchema.log_dataset, environment === "production"));
  return {
    token: first(env.AXIOM_TOKEN, headers.authorization?.replace(/^Bearer\s+/iu, "")),
    logs,
    traces: first(env.CHALK_TRACE_DATASET, registered(axiomSchema.trace_dataset, logs === axiomSchema.log_dataset)),
  };
}

/** One kernel op for each service, in the shape the servers' rows have in the log dataset. JSON leaves out what the deploy does not name. @param {Deploy} deploy @param {number} now */
export function releaseRows(deploy, now) {
  const source = `deploy-${randomUUID()}`;
  return deploy.services.map((service, index) => ({
    _time: new Date(now).toISOString(),
    service: { name: "chalk-release" },
    attributes: {
      kind: "op",
      name: EVENT,
      op_id: randomUUID(),
      ...(deploy.status === "failed" ? { outcome: "error", reason_code: "unclassified" } : { outcome: "ok" }),
      duration_ms: deploy.started_ms && Math.max(0, now - deploy.started_ms),
      event_id: randomUUID(),
      source_id: source,
      seq: index + 1,
      schema_ver: registry.schema_ver,
      clock_state: "server",
      est_server_ms: now,
      module: service,
      env: deploy.environment,
      release_sha: deploy.commit,
      release_status: deploy.status,
      release_id: deploy.release,
      run_url: deploy.url,
      actor: deploy.actor,
    },
  }));
}

const TITLES = /** @type {Record<string, string>} */ ({ succeeded: "Deployed", failed: "Failed deploy of", rolled_back: "Rolled back" });

/** The chart line, at the deploy's start. Without one it names no time and Axiom uses its own clock, since it refuses a time in the future. @param {Deploy} deploy @param {string[]} datasets */
export function annotationOf(deploy, datasets) {
  return {
    type: `${deploy.environment}-deploy`,
    datasets,
    time: deploy.started_ms && new Date(deploy.started_ms).toISOString(),
    title: `${TITLES[deploy.status]} ${deploy.services.join(", ")} ${deploy.commit.slice(0, 8)}`,
    description: [deploy.environment, deploy.release, deploy.actor && `by ${deploy.actor}`].filter(Boolean).join(" "),
    url: deploy.url,
  };
}

/** @param {typeof fetch} fetchImpl @param {string} token @param {string} path @param {unknown} body */
async function post(fetchImpl, token, path, body) {
  const response = await fetchImpl(`${AXIOM_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Axiom answered HTTP ${response.status}`);
  return response.json();
}

/**
 * Writes the row and the annotation, each on its own, so a token that may only ingest still leaves the row.
 * @param {Deploy} deploy
 * @param {{ env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, now: number }} options
 * @returns {Promise<string[]>} what could not be written
 */
async function emit(deploy, { env, fetchImpl, now }) {
  const { token, logs, traces } = destination(env, deploy.environment);
  if (!token || !logs) return [`${token ? "no log dataset" : "no Axiom token"} is configured, so nothing was written`];
  const ingest = async () => {
    const answer = await post(fetchImpl, token, `/v1/datasets/${encodeURIComponent(logs)}/ingest`, releaseRows(deploy, now));
    // A 200 can still have refused rows.
    if (answer.failed !== 0) throw new Error("Axiom did not accept every row");
  };
  const annotate = () => post(fetchImpl, token, "/v2/annotations", annotationOf(deploy, [logs, ...(traces ? [traces] : [])]));
  const results = await Promise.allSettled([ingest(), annotate()]);
  return results.flatMap((result, index) => (result.status === "rejected" ? [`the ${["release row", "chart annotation"][index]} was not written: ${result.reason?.message ?? "unknown error"}`] : []));
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, now?: number, out?: (line: string) => void, err?: (line: string) => void }} [options]
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, { env = process.env, fetchImpl = fetch, now = Date.now(), out = console.log, err = console.error } = {}) {
  /** @type {Command} */
  let command;
  try {
    command = parseCommand(argv, env);
  } catch (error) {
    err(`deploy marker: ${/** @type {Error} */ (error).message}\n${USAGE}`);
    return 64;
  }
  if (command.dryRun) {
    out(preview(command.deploy, env, now));
    return 0;
  }
  return mark(command, { env, fetchImpl, now, out, err });
}

/** What the command would write, as JSON. @param {Deploy} deploy @param {NodeJS.ProcessEnv} env @param {number} now */
function preview(deploy, env, now) {
  const { logs = null, traces } = destination(env, deploy.environment);
  const datasets = [logs, traces].filter((name) => typeof name === "string");
  return JSON.stringify({ dataset: logs, rows: releaseRows(deploy, now), annotation: annotationOf(deploy, datasets) }, null, 2);
}

/** Writes the marker, says how that went and gives the exit code. @param {Command} command @param {Required<NonNullable<Parameters<typeof main>[1]>>} io */
async function mark({ deploy, strict }, { env, fetchImpl, now, out, err }) {
  const problems = await emit(deploy, { env, fetchImpl, now }).catch((error) => [`nothing was written: ${error.message}`]);
  if (problems.length === 0) {
    out(`deploy marker: ${deploy.services.join(", ")} ${deploy.status} at ${deploy.commit.slice(0, 8)}`);
    return 0;
  }
  const label = env.GITHUB_ACTIONS ? "::warning title=Deploy marker::" : "warning: deploy marker: ";
  err(problems.map((problem) => label + problem).join("\n"));
  return Number(strict);
}

// Not import.meta.main: a rollback runs this on the runner's own Node, which can predate it and would then do nothing.
if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
