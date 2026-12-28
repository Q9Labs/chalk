import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = resolve(import.meta.dirname, "../..");
const promote = load(readFileSync(resolve(root, ".github/workflows/promote.yml"), "utf8"));
const release = load(readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8"));
const proofWorkflow = load(readFileSync(resolve(root, ".github/workflows/real-call-proof.yml"), "utf8"));
const needsOf = (job) => [job.needs ?? []].flat();

test("Promote moves the proof Spaces to chalk_sfu before it deploys", () => {
  const spaces = promote.jobs["chalk-sfu-spaces"];
  assert.equal(spaces.uses, "./.github/workflows/real-call-proof.yml");
  assert.deepEqual([spaces.with.environment, spaces.with.proofs], ["production", "chalk-sfu-spaces"]);
  assert.equal(spaces.with.release_sha, undefined, "the ensure step runs the dispatching master's proof code");
  assert.ok(needsOf(spaces).includes("approve"));
  assert.ok(needsOf(promote.jobs.release).includes("chalk-sfu-spaces"));
});

test("Promote's production proof and its rerun run on chalk_sfu, and none runs on Cloudflare", () => {
  const proof = promote.jobs.proof;
  assert.equal(proofWorkflow.env.CHALK_PROOF_MEDIA_PLANE, "chalk_sfu");
  assert.equal(proof.with.proofs, "${{ matrix.proofs }}");
  const lanes = JSON.parse(proof.strategy.matrix.replace(/^\$\{\{ fromJSON\(inputs\.capture_proofs && '/, "").replace(/' \|\| '.*$/, "")).include;
  assert.equal(lanes.length, 2, "two legs run at once, each on its own proof Space");
  assert.deepEqual(lanes.flatMap((lane) => lane.proofs.split(" ")).sort(), ["call-artifacts", "camera-share", "chat-upload", "leave-chalk-sfu"]);
  assert.ok(needsOf(proof).includes("release"));
  const rerun = promote.jobs["scorecard-rerun"];
  assert.equal(rerun.with.proofs, "leave-chalk-sfu");
  for (const proofs of [proof.strategy.matrix, rerun.with.proofs]) assert.doesNotMatch(proofs, /\b(leave|smoke|transcript)\b(?!-)/);
});

// The 60-cycle latency run measures production after the proofs, on the proof Space they used, and feeds the scorecard, so every gated
// action metric reaches it. It is not a proof: no rollback waits on it, and a failed or missing run is the scorecard gate's finding.
test("Promote measures action latency on the Chalk SFU after the proofs and scores it with the Leave card", () => {
  for (const name of ["latency", "latency-rerun"]) {
    const job = promote.jobs[name];
    assert.equal(job.uses, "./.github/workflows/real-call-proof.yml");
    assert.deepEqual([job.with.environment, job.with.latency, job.with.latency_only], ["production", true, true]);
    assert.equal(job.with.latency_samples, "60", "the kit measures 20 cycles unless it is asked for the 60 the gate needs");
  }
  assert.deepEqual(needsOf(promote.jobs.latency).sort(), ["proof", "release", "select"], "the proof Space is free only after the proofs");
  assert.ok(needsOf(promote.jobs["latency-rerun"]).includes("scorecard-rerun"), "the Leave rerun and the latency rerun share the proof Space");
  assert.deepEqual([promote.jobs.latency.with.scorecard_label, promote.jobs["latency-rerun"].with.scorecard_label], ["latency", "latency-rerun"]);
  for (const name of ["rollback", "rollback-npm", "result"]) assert.equal(needsOf(promote.jobs[name]).includes("latency"), false, `${name} does not wait for the latency run`);
  assert.ok(needsOf(promote.jobs.scorecard).includes("latency"));
  assert.ok(needsOf(promote.jobs["scorecard-final"]).includes("latency-rerun"));
  assert.equal(needsOf(promote.jobs["github-release"]).includes("latency"), false, "a failed first attempt does not outlive a passing rerun");
  const gate = promote.jobs.scorecard.steps.find((step) => step.id === "gate").run;
  assert.match(gate, /promote-gate\.sh first artifacts\/scorecard-proof\.json artifacts\/latency\/scorecard-chalk_sfu\.json/);
  assert.match(promote.jobs["scorecard-final"].steps.at(-1).run, /promote-gate\.sh final artifacts\/scorecard-proof\.json artifacts\/latency\/scorecard-chalk_sfu\.json/);
});

test("a failed Chalk SFU proof still rolls the release back", () => {
  for (const name of ["rollback", "rollback-npm"]) assert.match(promote.jobs[name].if, /needs\.proof\.result != 'success'/);
});

test("a Release job with an environment that runs after a failed dependency still needs the master ref", () => {
  for (const [name, job] of Object.entries(release.jobs)) {
    if (!job.environment || !String(job.if ?? "").includes("always()")) continue;
    const guarded = job.if.includes("github.ref == 'refs/heads/master'") || job.if.includes("needs.prepare-release.result == 'success'");
    assert.ok(guarded, `${name} runs under always() with an environment but no master-ref or prepare-release condition`);
  }
  assert.match(release.jobs["deploy-web"].if, /github\.ref == 'refs\/heads\/master'/);
});

test("only the call-artifacts proof leaves the production group that every other production proof shares", () => {
  const group = proofWorkflow.concurrency.group;
  assert.match(group, new RegExp(`format\\('real-call-proof-\\{0\\}\\{1\\}', inputs\\.environment \\|\\| 'production', inputs\\.proofs == 'call-artifacts' && '-recording' \\|\\| ''\\)`));
  const legs = JSON.parse(promote.jobs.proof.strategy.matrix.replace(/^\$\{\{ fromJSON\(inputs\.capture_proofs && '/, "").replace(/' \|\| '.*$/, "")).include;
  assert.deepEqual(legs.filter((leg) => leg.proofs === "call-artifacts").length, 1);
});

test("a production Chalk SFU run that spans both proof Spaces is refused, so no run overlaps Promote's other leg", () => {
  const steps = Object.values(proofWorkflow.jobs).flatMap((job) => job.steps ?? []);
  const guard = steps.find((step) => step.name === "Refuse a production run that spans both proof Spaces");
  assert.match(guard.if, new RegExp(`inputs\\.environment == 'production' && contains\\(inputs\\.proofs, 'call-artifacts'\\) && \\(inputs\\.proofs != 'call-artifacts' \\|\\| inputs\\.latency\\)`));
  assert.match(guard.run, /exit 1/);
  const calls = Object.values(promote.jobs).filter((job) => job.uses === "./.github/workflows/real-call-proof.yml" && job.with.environment === "production");
  for (const job of calls) assert.ok(!job.with.proofs?.includes("call-artifacts") || job.with.proofs.includes("matrix.proofs"), "Promote reaches call-artifacts only through its own leg");
});

// The MCP production check is a monitor of the deployed release: it runs beside the proofs when the release changes MCP, and nothing waits on it.
test("Promote runs the MCP production check only for a release that changes MCP, and the check has no schedule", () => {
  const change = promote.jobs["mcp-change"];
  const mcp = promote.jobs.mcp;
  assert.ok(needsOf(change).includes("release"));
  assert.match(change.if, /needs\.release\.result == 'success'/);
  assert.match(JSON.stringify(change.steps), /scripts\/mcp-proof\/changed\.mjs --previous .* --target/);
  assert.match(JSON.stringify(change.steps), /previous\.target_sha/);
  assert.equal(mcp.uses, "./.github/workflows/mcp-production-check.yml");
  assert.match(mcp.if, /needs\.mcp-change\.outputs\.changed == 'true'/);
  assert.match(mcp.if, /needs\.proof\.result == 'success'/, "a release being rolled back is not checked");
  for (const [name, job] of Object.entries(promote.jobs)) {
    if (["mcp", "mcp-change"].includes(name)) continue;
    assert.equal(
      needsOf(job).some((need) => need.startsWith("mcp")),
      false,
      `${name} does not wait for the MCP check`,
    );
  }
  const check = load(readFileSync(resolve(root, ".github/workflows/mcp-production-check.yml"), "utf8"));
  assert.deepEqual(Object.keys(check.on ?? check[true]).sort(), ["workflow_call", "workflow_dispatch"]);
});

// The managed release deploys the API, Sync and web, never the Chalk SFU nodes, so a release that changes the node's source must bring
// the nodes forward itself. Production nodes were left on an older build once, and every listen-only join was refused.
test("every production deploy brings the Chalk SFU nodes to the release before the API deploys", () => {
  const steps = release.jobs["deploy-managed"].steps;
  const names = steps.map((step) => step.name);
  const nodes = steps[names.indexOf("Bring the Chalk SFU nodes to this release before the API deploys")];
  const source = steps[names.indexOf("Check out the release source for the Chalk SFU nodes")];
  const api = names.indexOf("Deploy, health-check, and prove release");
  assert.ok(names.indexOf(nodes.name) > names.indexOf(source.name) && names.indexOf(nodes.name) < api, "the nodes move after their source is out and before the API");
  assert.equal(source.with.ref, "${{ inputs.target_sha }}", "the node is built from the release, not from the workflow revision");
  assert.equal(source.with["fetch-depth"], 0, "the node's running build must be findable in history");
  assert.match(nodes.if, /inputs\.managed_environment == 'production'/);
  assert.equal(nodes.env.CHALK_SFU_DEPLOY_BUNDLE, "${{ secrets.CHALK_SFU_DEPLOY_BUNDLE }}");
  assert.equal(nodes.env.SFU_FROM_CI, "1");
  assert.match(nodes.run, /scripts\/releases\/sfu_nodes\.py deploy/);
  assert.match(nodes.run, /--require-certificates/);
  assert.match(nodes.run, /SFU_SOURCE_ROOT="\$PWD\/release-source\/features\/media\/sfu"/);
  assert.equal(nodes["continue-on-error"], "${{ inputs.sfu_best_effort }}", "a run that restores service is never blocked by a node");
  assert.equal(source["continue-on-error"], "${{ inputs.sfu_best_effort }}");
  assert.equal(nodes["timeout-minutes"], "${{ inputs.sfu_best_effort && 20 || 50 }}", "a restore keeps most of its AWS credentials' hour");
  for (const trigger of ["workflow_dispatch", "workflow_call"]) {
    for (const input of ["sfu_force_restart", "sfu_best_effort"]) assert.equal(release.on[trigger].inputs[input].default, false, `${trigger} ${input}`);
  }
  assert.equal(release.on.workflow_call.inputs.sfu_force_restart.default, false);
});

// Nodes only move forward, so after a rollback the recorder beside each node would run in front of an API older than itself.
test("only a run that goes back switches recorders off, before the API, and says after it when one is left", () => {
  const steps = release.jobs["deploy-managed"].steps;
  const at = (id) => steps.findIndex((step) => step.id === id);
  const named = (name) => steps.findIndex((step) => step.name === name);
  const [off, confirm] = [steps[at("recorders-off")], steps[at("recorders-confirm")]];
  assert.ok(at("recorders-off") < at("sfu-nodes") && at("sfu-nodes") < named("Deploy, health-check, and prove release"), "off before the API moves");
  assert.ok(at("recorders-confirm") > named("Mark the retained production manifest healthy"), "a recorder that is left never hides that the API is back");
  assert.match(off.run, /sfu_recorders\.py off .*--target-sha "\$TARGET_SHA"/);
  assert.match(confirm.run, /sfu_recorders\.py confirm .*--target-sha "\$TARGET_SHA"/);
  assert.equal(off["continue-on-error"], true, "bringing a working API back always wins");
  assert.ok(off["timeout-minutes"] <= 5);
  assert.equal(confirm["continue-on-error"], undefined, "a recorder that is left ends the run red");
  assert.equal(release.jobs["deploy-managed"].outputs.recorders_left, "${{ steps.recorders-confirm.outputs.left }}");
  assert.equal(release.on.workflow_call.outputs.recorders_left.value, "${{ jobs.deploy-managed.outputs.recorders_left }}");

  const goesBack = "(inputs.pages_rollback_id != '' || (inputs.sfu_best_effort && !inputs.release_managed))";
  const hotfix = load(readFileSync(resolve(root, ".github/workflows/hotfix.yml"), "utf8"));
  for (const step of [off, confirm]) assert.ok(step.if.endsWith(`&& ${goesBack}`), step.name);
  const runsFor = (inputs) => Boolean(inputs.pages_rollback_id) || (inputs.sfu_best_effort === true && inputs.release_managed !== true);
  assert.equal(runsFor(promote.jobs.release.with), false, "a normal Promote touches no recorder");
  assert.equal(runsFor(hotfix.jobs.release.with), false, "a Hotfix going out touches no recorder");
  assert.equal(runsFor(promote.jobs.rollback.with), true);
  assert.equal(runsFor(hotfix.jobs.rollback.with), true);
  // `hotfix.py rollback-command` prints the return by hand, which may leave the web alone and then has no Pages ID.
  assert.equal(runsFor({ sfu_best_effort: true, release_managed: false }), true);
});

test("a Promote refuses a bundle whose recorder is newer than the live API before anything changes", () => {
  const read = promote.jobs["sfu-nodes"].steps.find((step) => /sfu_recorders\.py check/.test(step.run ?? ""));
  assert.match(read.run, /sfu_recorders\.py check .*--target-sha "\$TARGET_SHA" --live-sha "\$LIVE_SHA"/);
  assert.equal(read.env.LIVE_SHA, "${{ fromJSON(needs.select.outputs.selection).previous.target_sha }}");
});

test("a Promote reads the nodes before it waits for calls, and restarts a node without waiting only when it already allows live calls", () => {
  const preflight = promote.jobs["sfu-nodes"];
  assert.deepEqual(needsOf(preflight).sort(), ["approve", "select"]);
  assert.equal(preflight.environment.name, "production", "the bundle is a production environment secret");
  assert.match(JSON.stringify(preflight.steps), /sfu_nodes\.py check --environment production/);
  for (const name of ["live-calls", "release"]) assert.ok(needsOf(promote.jobs[name]).includes("sfu-nodes"), `${name} waits for the node preflight`);
  assert.equal(promote.jobs.release.with.sfu_force_restart, "${{ inputs.allow_live_calls }}");
  assert.equal(promote.jobs.release.with.sfu_best_effort, undefined, "a forward release stops when a node cannot be brought forward");
  assert.equal(promote.jobs.rollback.with.sfu_force_restart, false, "a rollback after a failed proof never force-cuts live SFU calls");
  assert.equal(promote.jobs.rollback.with.sfu_best_effort, true);
});

test("a person's Promote does not wait for classes before the API and Sync move over", () => {
  const wait = promote.jobs["live-calls"].steps.find((step) => /live_calls\.py/.test(step.run ?? ""));
  assert.equal(wait.if, "inputs.deploy_before != ''", "only an automatic release waits");
  const readers = release.jobs["deploy-managed"].steps.filter((step) => /live_calls\.py/.test(JSON.stringify(step)));
  assert.deepEqual(
    readers.map((step) => step.id),
    ["sfu-nodes"],
    "only the nodes read the live calls",
  );
});

test("a Promote reads the live calls right before each node drains, and a refusal there rolls nothing back", () => {
  assert.equal(promote.jobs.release.with.live_calls_recheck, "${{ !inputs.allow_live_calls }}");
  assert.equal(promote.jobs.rollback.with.live_calls_recheck, undefined, "a rollback restores service and never waits for calls");
  for (const name of ["rollback", "rollback-npm"]) {
    assert.match(promote.jobs[name].if, /needs\.release\.outputs\.live_calls_refused != 'true'/, `${name} leaves a refused release alone`);
  }
  assert.equal(release.on.workflow_call.inputs.live_calls_recheck.default, false);
  const steps = release.jobs["deploy-managed"].steps;
  const nodes = steps.findIndex((step) => step.id === "sfu-nodes");
  const recheck = steps.findIndex((step) => step.id === "live-calls-recheck");
  const backend = steps.findIndex((step) => step.name === "Deploy, health-check, and prove release");
  assert.ok(nodes >= 0 && nodes < recheck && recheck === backend - 1, "the stop sits right before the backend deploy, after the nodes");
  // Each node reads the calls again after its image is built and loaded, right before its own drain, and reports a refusal apart from a failure.
  assert.equal(steps[nodes].env.SFU_BEFORE_DRAIN, "${{ inputs.live_calls_recheck && format('python3 {0}/scripts/releases/live_calls.py', github.workspace) || '' }}");
  assert.match(steps[nodes].run, /"\$status" == 75 \]\]; then echo "refused=true"/);
  assert.match(readFileSync(resolve(root, "infrastructure/sfu/deploy"), "utf8"), /SFU_BEFORE_DRAIN[\s\S]*exit 75[\s\S]*==> installing certificates[\s\S]*==> draining/);
  assert.match(steps[recheck].if, /steps\.sfu-nodes\.outputs\.refused == 'true'/);
  assert.match(steps[recheck].run, /refused=true/);
  assert.equal(release.jobs["deploy-managed"].outputs.live_calls_refused, "${{ steps.live-calls-recheck.outputs.refused }}");
  assert.equal(release.on.workflow_call.outputs.live_calls_refused.value, "${{ jobs.deploy-managed.outputs.live_calls_refused }}");
  // Auto-promote counts attempts and pages through the same classifier, which knows a refusal by this step's name.
  const classifier = readFileSync(resolve(root, "scripts/releases/promote_refusal.py"), "utf8");
  assert.ok(classifier.includes(`RECHECK_STEP = '${steps[recheck].name}'`), "promote_refusal.py names the stop");
  const auto = load(readFileSync(resolve(root, ".github/workflows/auto-promote.yml"), "utf8"));
  const autoSteps = auto.jobs.promote.steps;
  for (const id of ["tried", "promote"]) {
    assert.match(autoSteps.find((step) => step.id === id).run, /scripts\/releases\/promote_refusal\.py/, `${id} uses the shared classifier`);
  }
});

test("a Hotfix and its rollback bring the nodes forward without waiting for calls", () => {
  const hotfix = load(readFileSync(resolve(root, ".github/workflows/hotfix.yml"), "utf8"));
  for (const name of ["release", "rollback"]) {
    assert.equal(hotfix.jobs[name].with.sfu_force_restart, true, name);
    assert.equal(hotfix.jobs[name].with.sfu_best_effort, true, name);
  }
});
