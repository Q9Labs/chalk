import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = resolve(import.meta.dirname, "../..");
const workflow = (name) => load(readFileSync(resolve(root, ".github/workflows", name), "utf8"));
const needsOf = (job) => [job.needs ?? []].flat();
const stepNamed = (job, name) => job.steps.find((item) => item.name === name);

const ci = workflow("ci.yml");
const proofs = workflow("nightly-proofs.yml");
const images = workflow("stack-images.yml");

// The proofs of a cut need the API and Sync images and their manifest, not the media archives, so they start without waiting for the
// archives. The release workflow still ends only after the archives are built and bound to the final manifest, so the cut is
// recorded (and Promote can ship it) only with verified media.
test("The proofs and the latency run of a cut start with the image manifest, beside the media archives", () => {
  const { proof, "stack-images": stack, "publish-image-manifest": early, "publish-managed-manifest": final } = ci.jobs;
  assert.deepEqual(needsOf(proof), ["plan-managed", "publish-image-manifest", "stack-images"]);
  assert.deepEqual(needsOf(stack), [], "the SFU image builds beside the release's own builds");
  for (const job of [proof, stack]) assert.match(job.if, /inputs\.proofs != ''/, "only a caller that names proofs gets them");
  assert.equal(proof.uses, "./.github/workflows/nightly-proofs.yml");
  assert.equal(proof.with.image_source, "manifest");
  assert.equal(proof.with.images_prebuilt, true);
  assert.equal(proof.with.manifest_artifact, "release-images-${{ needs.plan-managed.outputs.release_id }}");
  assert.equal(proof.with.proofs, "${{ inputs.proofs }}");
  assert.equal(proof.with.release_id, "${{ needs.plan-managed.outputs.release_id }}");
  assert.equal(proof.with.release_run_id, undefined, "the lanes read the manifest from this run");
  assert.equal(stack.with.published_cut, true);
  assert.deepEqual(
    Object.keys(ci.on.workflow_call.outputs).filter((name) => name.startsWith("proof_")),
    ["proof_result", "proof_failure", "proof_results"],
  );

  assert.ok(!needsOf(early).includes("build-media"), "the image manifest does not wait for the media archives");
  assert.deepEqual(needsOf(early), ["plan-managed", "check-managed-contracts", "merge-managed-images"]);
  assert.deepEqual(needsOf(final), ["plan-managed", "publish-image-manifest", "build-media"], "the release manifest is the image manifest plus the media binding");
  assert.deepEqual(needsOf(ci.jobs["prepare-release"]), ["plan-managed", "publish-managed-manifest"], "the release ends after the media archives are bound");
  assert.equal(ci.on.workflow_call.outputs.release_id.value, "${{ jobs.prepare-release.outputs.release_id }}", "a cut is recorded only from the finished release");
  for (const name of ["proof", "start-latency", "stack-images"]) assert.ok(!needsOf(ci.jobs["prepare-release"]).includes(name));
});

test("The image manifest is generated once, and the release manifest is that file plus the media binding", () => {
  const { "publish-image-manifest": early, "publish-managed-manifest": final } = ci.jobs;
  assert.ok(stepNamed(early, "Generate component-aware manifest"));
  assert.equal(stepNamed(final, "Generate component-aware manifest"), undefined, "the release manifest is not generated a second time");
  const upload = (job) => job.steps.find((item) => item.id === "manifest-upload").with;
  assert.equal(upload(early).name, "release-images-${{ needs.plan-managed.outputs.release_id }}");
  assert.equal(upload(early).path, "infrastructure/managed-episode/generated/${{ needs.plan-managed.outputs.release_id }}.json");
  assert.equal(upload(final).name, "release-manifest-${{ needs.plan-managed.outputs.release_id }}", "Promote and every later reader keep the artifact they read today");
  assert.equal(upload(final).path, "infrastructure/managed-episode/generated/${{ needs.plan-managed.outputs.release_id }}*.json");
  const download = stepNamed(final, "Download the image manifest").with;
  assert.equal(download.name, "release-images-${{ needs.plan-managed.outputs.release_id }}");
  assert.equal(download.path, "${{ runner.temp }}/image-manifest");
  assert.match(stepNamed(final, "Place the image manifest beside the media binding").run, /destination="infrastructure\/managed-episode\/generated\/\$RELEASE_ID\.json"[\s\S]*cp "\$RUNNER_TEMP\/image-manifest\/\$RELEASE_ID\.json" "\$destination"/);
  const order = final.steps.map((item) => item.name);
  assert.ok(order.indexOf("Place the image manifest beside the media binding") < order.indexOf("Bind media members to the backend artifact"));
  assert.ok(order.indexOf("Bind media members to the backend artifact") < order.indexOf("Upload release manifest"));
});

test("A run builds its stack images once per architecture and every lane loads the one its runner needs", () => {
  const { lane, images: build } = proofs.jobs;
  assert.equal(build.uses, "./.github/workflows/stack-images.yml");
  assert.equal(build.if, "${{ !inputs.images_prebuilt }}", "a caller that prebuilt them skips the job");
  assert.deepEqual(needsOf(lane), ["prepare", "images"]);
  assert.match(lane.if, /contains\(fromJSON\('\["success","skipped"\]'\), needs\.images\.result\)/, "a skipped job does not skip the lanes; a failed one does");
  assert.equal(proofs.on.workflow_call.inputs.images_prebuilt.default, false);
  assert.equal(stepNamed(lane, "Build the images that the cut does not publish"), undefined, "no lane builds an image itself");
  const download = stepNamed(lane, "Download the images that the cut does not publish").with;
  assert.equal(download.name, "stack-images-${{ matrix.proof == 'latency' && 'amd64' || 'arm64' }}");
  assert.match(stepNamed(lane, "Load the images that the cut does not publish").run, /gunzip -c .*images\.tar\.gz.* \| docker load/);
  assert.equal(lane["runs-on"], "${{ matrix.proof == 'latency' && 'ubuntu-24.04' || 'ubuntu-24.04-arm' }}", "latency is the one x86 lane");
  const { build: job } = images.jobs;
  assert.equal(job["runs-on"], "${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04' }}");
  const upload = job.steps.at(-1).with;
  assert.equal(upload.name, "stack-images-${{ matrix.arch }}");
  assert.equal(upload.overwrite, true, "a re-run of the build job replaces the artifact");
});

test("The architectures built are the ones the lanes run on", () => {
  const directory = mkdtempSync(join(tmpdir(), "stack-images-"));
  const output = join(directory, "output");
  const arches = (names) => {
    rmSync(output, { force: true });
    execFileSync("bash", ["-c", images.jobs.arches.steps[0].run], { env: { ...process.env, GITHUB_OUTPUT: output, PROOFS: names }, stdio: ["ignore", "ignore", "pipe"] });
    return JSON.parse(
      readFileSync(output, "utf8")
        .trim()
        .replace(/^arches=/, ""),
    );
  };
  try {
    assert.deepEqual(arches("camera-share long-call web-call"), ["arm64"]);
    assert.deepEqual(arches("latency"), ["amd64"]);
    assert.deepEqual(arches("camera-share latency latency-smoke"), ["amd64", "arm64"]);
    assert.throws(() => arches("camera-share; echo"), /Command failed/, "a proof name is checked before it reaches a command");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// A reusable workflow cannot ask for more token permission than its caller grants, and GitHub refuses the whole call at start-up when it does,
// whether or not the job that asks would run. Promote, Hotfix and the rehearsals call this workflow and grant read, so no job of it may ask for more.
test("No job of the release workflow asks for more than its callers grant", () => {
  const asking = Object.entries(ci.jobs).filter(([, job]) => job.permissions?.actions === "write");
  assert.deepEqual(
    asking.map(([name]) => name),
    [],
    "actions: write",
  );
  assert.equal(ci.jobs.proof.permissions, undefined, "the proof call takes the workflow's own permissions");
});
