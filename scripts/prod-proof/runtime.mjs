import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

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
export async function waitFor(label, probe, timeoutMs = 120_000, intervalMs = 2000, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const value = await probe();
    if (value) return value;
    await delay(intervalMs, undefined, { signal });
  }
  throw new ProofError("timeout", `${label} timed out after ${timeoutMs / 1000}s`);
}
export async function save(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}
export async function saveOwnership(run) {
  const path = join(run.directory, "ownership.json");
  const temporary = join(dirname(path), `.ownership-${randomUUID()}.tmp`);
  try {
    await save(temporary, run.ownership);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
const requiredConfigFields = ["api_key", "tenant_id", "api_url", "web_url", "proof_origin", "webhook_service_url", "webhook_endpoint_id"];
export function environmentConfig(environment) {
  return Object.fromEntries(requiredConfigFields.map((name) => [name, environment[`CHALK_PROOF_${name.toUpperCase()}`]]));
}
function checkCapabilities(readiness) {
  check(readiness?.capabilities?.recording === "enabled", "API readiness: Recording is not enabled", "capability-disabled");
  check(readiness?.capabilities?.transcription === "enabled", "API readiness: Transcription is not enabled", "capability-disabled");
}
async function configurationFields(source) {
  if (source === "env") return environmentConfig(process.env);
  return Object.fromEntries(JSON.parse(await command("op", ["item", "get", "chalk - prod - tenant credentials - proof", "--vault", "dev", "--format", "json"])).fields.map((field) => [field.label, field.value]));
}
// capabilities: false skips the Recording and Transcription check, for a proof that runs against a stack without the recorder fleet.
export async function loadConfig({ readiness = true, capabilities = true } = {}) {
  const source = process.env.CHALK_PROOF_CONFIG_SOURCE ?? "1password";
  check(["env", "1password"].includes(source), "CHALK_PROOF_CONFIG_SOURCE must be env or 1password", "configuration");
  const fields = await configurationFields(source);
  for (const name of requiredConfigFields) {
    check(fields[name], `Proof configuration is missing ${name}`, "configuration");
  }
  check(fields.api_key.startsWith("chalk_sk_"), "Proof API key must use the chalk_sk_ namespace", "configuration");
  if (readiness) {
    const ready = await request(fields, "GET", "/readyz");
    if (capabilities) checkCapabilities(ready);
    // A stack without Transcription answers 503 to the Transcript list, so cleanup has no Transcripts to look for.
    else if (ready?.capabilities?.transcription !== "enabled") return { ...fields, transcription_disabled: true };
  }
  return fields;
}
// The proof declares that its SDK can use the Chalk SFU.
export const mediaProviders = { "X-Chalk-Media-Providers": "chalk_sfu" };
export const mediaPlane = "chalk_sfu";
export async function request(config, method, path, body, authorization = {}, extraHeaders = {}, signal) {
  let response;
  try {
    response = await fetch(new URL(path, config.api_url), {
      method,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Chalk-Production-Proof/1.0",
        Origin: config.web_url,
        "Idempotency-Key": randomUUID(),
        ...authorization,
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
  } catch (error) {
    // fetch's own error has no stack frames; take them here so the public line names the caller.
    Error.captureStackTrace(error);
    throw error;
  }
  if (response.status === 404) {
    const error = new ProofError("api", "API resource not found");
    error.apiCode = "resource.not_found";
    error.status = 404;
    throw error;
  }
  const value = await readResponse(response, method);
  maskCredentials(value);
  return value;
}
async function readResponse(response, method) {
  if (response.status === 204) return undefined;
  const contentType = response.headers.get("Content-Type") ?? "";
  if (!contentType.includes("json")) {
    // A proxy or edge error page is not an API answer; keep its status instead of a JSON parse error.
    await response.body?.cancel();
    const error = new ProofError("api", `API ${method} answered ${contentType.split(";")[0] || "no content type"}: HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const value = await response.json();
  if (!response.ok) {
    const error = new ProofError("api", `API ${method} failed: HTTP ${response.status}, ${errorCode(value)}`);
    error.apiCode = errorCode(value);
    error.status = response.status;
    throw error;
  }
  return value;
}
function errorCode(value) {
  // Error messages and URLs can contain production identifiers; report only codes.
  if (value.error) return value.error.code;
  return value.code ?? "unknown";
}
export async function createRun(config, directory, signal = new AbortController().signal, runId = randomUUID()) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  check(config.api_key, "Proof configuration is missing api_key", "configuration");
  const owner = { Authorization: `Bearer ${config.api_key}` };
  const run = {
    config,
    directory,
    runId,
    label: `chalk-proof:${runId}`,
    owner,
    signal,
    ownership: {},
    resources: [],
    cleanup: [],
    wait: (ms) => delay(ms, undefined, { signal }),
  };
  run.ownerRequest = (method, path, body, headers) => request(config, method, path, body, owner, headers);
  run.tenantPath = `/v1/tenants/${config.tenant_id}`;
  return run;
}
const publicReasons = new Set(["configuration", "capability-disabled", "evidence-assertion", "timeout", "capture-slot-held", "media-plane-config", "proof-space-busy", "proof-origin-busy", "webhook-transport"]);
// An API error code is a fixed dotted name, such as episode.capacity_exceeded.
const apiCodeShape = /^[a-z_]{1,40}\.[a-z_]{1,60}$/;
function apiFailure(error) {
  const status = Number.isInteger(error.status) ? error.status : "unknown";
  const code = typeof error.apiCode === "string" && apiCodeShape.test(error.apiCode) ? error.apiCode : "unknown";
  return `api:${status}:${code}`;
}
// Proof logs are public and an error message can hold tokens, signed URLs or addresses. An error with no public reason
// is named only by parts that cannot: its class, a system code, message parts of a fixed shape and the proof lines that threw it.
function messageSummary(message) {
  if (/^(fetch failed|[a-z][a-z0-9_-]{0,30} failed \(exit (\d{1,3}|E[A-Z]{2,15}|unknown)\))$/.test(message)) return message;
  const browser = /^((?:browserType|browser|browserContext|page|frame|locator)\.[A-Za-z]{1,40}): (?:([A-Z][A-Za-z]{0,30}Error)\b)?/.exec(message);
  if (!browser) return "";
  const known = /net::ERR_[A-Z_]{1,60}|Target page, context or browser has been closed|Execution context was destroyed/.exec(message);
  return [browser[1], browser[2], known?.[0]].filter(Boolean).join(" ");
}
function errorSummary(error) {
  const name = /^[A-Za-z]{0,40}Error$/.exec(error.name)?.[0];
  const code = [error.code, error.cause?.code].find((value) => /^(E[A-Z_]{2,20}|(ERR|UND_ERR)_[A-Z0-9_]{2,60})$/.test(value));
  const what = [name, code].filter(Boolean).join(" ");
  if (!what) return "unknown";
  const frames = String(error.stack).matchAll(/^\s+at .*\/scripts\/prod-proof\/([a-z0-9-]+(?:\.test)?\.mjs):(\d+):\d+\)?$/gm);
  const where = [...frames].slice(0, 3).map(([, file, row]) => `${file}:${row}`);
  const summary = messageSummary(String(error.message));
  return `${what}${summary ? `: ${summary}` : ""}${where.length ? ` at ${where.join(" < ")}` : ""}`;
}
function nestedFailure(error, depth) {
  if (depth >= 3 || !(error instanceof AggregateError)) return errorSummary(error);
  return failureReason(error.errors[0] ?? {}, depth + 1);
}
function failureReason(error, depth = 0) {
  if (publicReasons.has(error.reason)) return error.reason;
  if (error.reason === "api") return apiFailure(error);
  if (["AbortError", "TimeoutError"].includes(error.name)) return "timeout";
  return nestedFailure(error, depth);
}
// Only a failed measured() check prints its message; every other error keeps its message private.
function assertionMessages(error, depth = 0) {
  if (error?.measured === true) return [error.message];
  if (depth >= 3 || !(error instanceof AggregateError)) return [];
  return error.errors.flatMap((inner) => assertionMessages(inner, depth + 1));
}
export function publicFailure(phase, error, output = console.error) {
  const messages = assertionMessages(error);
  const detail = messages.length ? `: ${messages.join("; ").slice(0, 1500)}` : "";
  output(`PROOF ${phase}: failed (${failureReason(error ?? {})})${detail}`);
}
function maskCredential(name, value) {
  if (!value || !/secret|token|credential|jwt/i.test(name)) return;
  console.log(`::add-mask::${value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
}
export function maskCredentials(value) {
  if (!process.env.GITHUB_ACTIONS) return;
  if (value === null || typeof value !== "object") return;
  Object.entries(value).forEach(([name, entry]) => {
    if (typeof entry === "string") maskCredential(name, entry);
    else maskCredentials(entry);
  });
}

export async function recordResult(run, report, name, execute) {
  console.log(`PROOF ${name}: started`);
  try {
    report.proofs[name] = { result: "passed", evidence: await execute() };
    console.log(`PROOF ${name}: passed`);
  } catch (error) {
    report.proofs[name] = { result: "failed", error: errorEvidence(error) };
    publicFailure(name, error);
  }
  await save(`${run.directory}/report.json`, report);
}

export function errorEvidence(error) {
  return {
    stack: error.stack ?? String(error),
    errors: error.errors?.map(errorEvidence),
    cause: error.cause ? errorEvidence(error.cause) : undefined,
  };
}
