#!/usr/bin/env node
import { recordingRejoinProof } from "./recording-rejoin.mjs";
import { callArtifactsProof, captureCall } from "./call-artifacts.mjs";
import { leaveProof } from "./leave.mjs";
import { leaveChalkSfuProof } from "./leave-chalk-sfu.mjs";
import { ensureChalkSfuSpaces } from "./chalk-sfu-spaces.mjs";
import { chatUploadProof } from "./chat-upload.mjs";
import { longCallPlan, longCallProof } from "./long-call.mjs";
import { deployHoldProof } from "./deploy-hold.mjs";
import { resolve } from "node:path";
import { dryRunNames, noBrowserNames, proofDescription, proofNames, proofPlan } from "./registry.mjs";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { loadConfig, save, check, publicFailure, recordResult, errorEvidence } from "./runtime.mjs";
import { cleanupRun, cleanupByRunId, runLabel, sweptRun } from "./cleanup.mjs";
import { checkEpisodesStayedOnSfuNode } from "./sfu-node.mjs";
import { createProofKey, prepareIntegration, recordProof, exportProof, transcriptProof, smokeProof } from "./proofs.mjs";

const plans = Object.fromEntries(proofNames.map((name) => [name, proofPlan(name)]));
const dryRunPlans = { "long-call": longCallPlan };
const dryRuns = Object.fromEntries(dryRunNames.map((name) => [name, dryRunPlans[name]]));
const usage = `Usage: pnpm prod:proof [${proofNames.join("|")}] [--force-layer-switch|--no-layer-switch] [--sfu-node=<node>] [${dryRunNames.join("|")} --dry-run]
${proofNames.map((name) => `  ${name}: ${proofDescription(name)}`).join("\n")}
Cleanup: pnpm prod:proof cleanup <run-id>
--sfu-node=fra1-a (or CHALK_PROOF_SFU_NODE) runs every call of the proof on that Chalk SFU node and fails when it cannot; other nodes need no drain.
Default: all, with forced layer switch. Each subcommand creates and cleans its own run.
Requirements: op (vault dev, local configuration only), ffmpeg, ffprobe, ImageMagick, Chromium,
             macOS say or Linux espeak; pnpm install and pnpm --filter @q9labsai/chalk-client exec playwright install chromium.
${noBrowserNames.join(" and ")} need no browser. CHALK_PROOF_CANDIDATE_SDK_ENTRY (optional) is the path to a built SDK entry to prove instead of the checkout, such as an installed package's dist/index.js.
Private artifacts: .private/prod-proof/<run>/ (never commit). Configuration is loaded from 1Password or environment variables; API readiness checks capabilities.`;
const nodeOption = "--sfu-node=";
const args = process.argv.slice(2).filter((argument) => !argument.startsWith(nodeOption));
const node = process.argv.slice(2).find((argument) => argument.startsWith(nodeOption));
if (node !== undefined) process.env.CHALK_PROOF_SFU_NODE = node.slice(nodeOption.length);
const mode = args.find((argument) => !argument.startsWith("--")) ?? "all";
const known = new Set([...Object.keys(plans), "--force-layer-switch", "--no-layer-switch", "--dry-run"]);
const invalid = [!plans[mode], node === nodeOption, args.some((arg) => !known.has(arg)), args.filter((arg) => Object.hasOwn(plans, arg)).length > 1, args.includes("--force-layer-switch") && args.includes("--no-layer-switch"), args.includes("--dry-run") && !dryRuns[mode]].some(Boolean);
if (args.includes("--help")) console.log(usage);
else if (!invalid && args.includes("--dry-run")) console.log(dryRuns[mode]());
else if (mode === "cleanup") {
  try {
    check(args.length === 2, "cleanup requires one run ID");
    runLabel(args[1]);
    await cleanupByRunId(await loadConfig({ readiness: false }), args[1]);
    console.log("PROOF cleanup: passed");
  } catch (error) {
    const directory = resolve(".private", "prod-proof", `cleanup-${randomUUID()}`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await save(`${directory}/error.json`, errorEvidence(error));
    publicFailure("cleanup", error);
    process.exitCode = 1;
  }
} else if (invalid) {
  console.error(usage);
  process.exitCode = 1;
} else await main(mode, args.includes("--force-layer-switch") || (mode === "all" && !args.includes("--no-layer-switch")));

async function runProofs(run, plan, report, forceLayerSwitch) {
  let receiver;
  let captured;
  if (plan.media) {
    receiver = await prepareIntegration(run, plan.webhooks);
    captured = await recordProof(run, receiver, plan.cameraShare, forceLayerSwitch, plan.rejoin, plan.recordingRequired);
  }
  let call;
  if (plan.callArtifacts) {
    receiver = await prepareIntegration(run, plan.webhooks);
    call = await captureCall(run, receiver);
  }
  if (plan.longCall) receiver = await prepareIntegration(run, false);
  if (plan.ensureSpaces) await createProofKey(run);
  const actions = {
    "long-call": () => longCallProof(run, receiver),
    "deploy-hold": () => deployHoldProof(run, receiver),
    leave: () => leaveProof(run),
    "leave-chalk-sfu": () => leaveChalkSfuProof(run),
    "chalk-sfu-spaces": () => ensureChalkSfuSpaces(run),
    "chat-upload": () => chatUploadProof(run),
    "camera-share": async () => {
      check(!captured.camera.error, captured.camera.error);
      return captured.camera;
    },
    export: () => exportProof(run),
    "recording-rejoin": () => {
      check(report.proofs.export.result === "passed", "MP4 Export/download did not pass");
      return recordingRejoinProof(run, report.proofs.export.evidence);
    },
    smoke: () => {
      check(report.proofs.export.result === "passed", "MP4 Export/download did not pass");
      return smokeProof(run, receiver);
    },
    transcript: () => transcriptProof(run, receiver),
    "call-artifacts": () => {
      check(report.proofs.export.result === "passed", "MP4 Export/download did not pass");
      return callArtifactsProof(run, call);
    },
  };
  for (const name of plan.proofs) await recordResult(run, report, name, actions[name]);
}
async function clean(run, report) {
  if (!run) return;
  try {
    await cleanupRun(run);
    report.cleanup = "passed";
  } catch (error) {
    report.cleanup = "failed";
    report.cleanupError = errorEvidence(error);
    publicFailure("cleanup", error);
  }
}
async function finish(run, report, plan, directory) {
  await clean(run, report);
  report.completedAt = new Date().toISOString();
  report.wallSeconds = (performance.now() - report.startedMonotonic) / 1000;
  delete report.startedMonotonic;
  const complete = [!report.error, report.cleanup === "passed", ...plan.proofs.map((name) => report.proofs[name]?.result === "passed")].every(Boolean);
  report.result = complete ? "passed" : "failed";
  await save(`${directory}/report.json`, report);
  console.log(`Production proof ${report.result}; cleanup ${report.cleanup}`);
  if (!complete) process.exitCode = 1;
}
async function main(mode, forceLayerSwitch) {
  const runId = process.env.CHALK_PROOF_RUN_ID ?? `${Date.now()}-${randomUUID()}`;
  runLabel(runId);
  const directory = resolve(".private", "prod-proof", runId);
  const report = {
    mode,
    runId,
    startedMonotonic: performance.now(),
    startedAt: new Date().toISOString(),
    proofs: {},
    cleanup: "not-started",
    result: "failed",
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  console.log(`Private evidence: ${directory}`);
  let run;
  const interruption = new AbortController();
  const stop = () => interruption.abort(new Error("Production proof interrupted"));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const config = await loadConfig({ capabilities: plans[mode].recorderFleet !== false });
    run = await sweptRun(config, directory, runId, interruption.signal);
    await runProofs(run, plans[mode], report, forceLayerSwitch);
    report.sfuNode = await checkEpisodesStayedOnSfuNode(run);
  } catch (error) {
    report.error = errorEvidence(error);
    publicFailure("setup-or-capture", error);
  } finally {
    await finish(run, report, plans[mode], directory);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
