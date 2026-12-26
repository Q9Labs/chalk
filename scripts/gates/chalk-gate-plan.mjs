#!/usr/bin/env node
import { commandBatches } from "./command-batches.mjs";
import { selfTestFiles } from "./self-test-files.mjs";
import { collaborationProofPaths } from "./collaboration-proof-paths.mjs";
import { releaseContractRoots } from "./release-contract-paths.mjs";
import { workflowGraphRoots } from "./workflow-graph-roots.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { DIAGNOSE_CALL_INPUTS, DIAGNOSE_CALL_TESTS } from "../diagnose-call/inputs.mjs";
import { loadManifest, pathPrefix } from "../../tools/formal/manifest.mjs";
import { gitLines } from "../lib/git.mjs";
import { isWindows } from "../lib/platform.mjs";
import { repositoryRoot } from "../lib/repository.mjs";
import { ratchetArgsFor } from "./ratchet-scope.mjs";
import { demotion, RegisterError, requireRegistered } from "./register.mjs";
export const workspaceRoots = ["apps", "infrastructure", "packages", "sdks/typescript", "tools"];
const CALL_LEAK_SHARDS = 3;
const sourceExtensions = new Set([".cjs", ".ex", ".exs", ".go", ".js", ".jsx", ".kt", ".mjs", ".ts", ".tsx"]);
const formatExtensions = new Set([".css", ".html", ".js", ".json", ".jsonc", ".jsx", ".md", ".mdx", ".mjs", ".ts", ".tsx", ".yaml", ".yml"]);
const dependencyBasenames = new Set(["go.mod", "go.sum", "mix.exs", "mix.lock", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
const gateDefinitionPaths = new Set(["package.json", "pnpm-workspace.yaml"]);
// q9gate matches these by basename and directory anywhere in the tree. The CI job selection matches the same names,
// except for documentation and the data files below: baselines that only lanes of the checks group read.
const gateDefinitionNames = new Set([".dependency-cruiser.cjs", "gate.config.ts", "lefthook.yml", "turbo.json"]);
const gateDefinitionDirectories = [".github/workflows/", "scripts/gates/"];
const analysisBaseline = "scripts/gates/analysis-baseline.json";
const gateDataFiles = new Set([".fallowrc.json", ".oxlintrc.json", analysisBaseline, ...["design-tokens-baseline", "explicit-any-baseline", "mock-call-baseline", "ratchets"].map((name) => `scripts/gates/${name}.json`)]);
// A pull request treats only these workflows as gate behavior: the Gate itself and the cache warm-up it starts from. The release, proof and publish workflows change no lane's inputs; the graph tests and the release contracts check them.
const gateWorkflowFiles = new Set([".github/workflows/gate.yml", ".github/workflows/cache-warm.yml"]);
export { workflowGraphRoots };
export const workflowGraphNodeTests = [
  "features/scorecard/promote-graph.test.mjs",
  "features/scorecard/nightly-graph.test.mjs",
  "features/scorecard/nightly-latency-graph.test.mjs",
  "features/scorecard/deployment-records.test.mjs",
  "apps/mobile/scripts/release/nightly-current-cut.test.mjs",
  "scripts/gates/gate-runner-label.test.mjs",
  "scripts/gates/stale-merge-group.test.mjs",
];
// The proof-bundle lane runs every test under scripts/prod-proof and scripts/web-proof, including chalk-sfu-spaces-run.test.mjs and proof-space.test.mjs, which also read real-call-proof.yml. The SFU lane runs this whole file too, but a change that selects only the workflow-graph lane skips that lane.
// What the proof tests run or read: the proof scripts, the media analyzer and its helpers, the scorecard modules, budgets and workflow they import, the API access-grant types, the web routes, docs manifest and public association files they read, and the client sources and dependencies they bundle.
const proofTestRoots = [
  "scripts/prod-proof",
  "scripts/web-proof",
  "scripts/recorder/analyze-media.mjs",
  "scripts/recorder/file-sha256.mjs",
  "scripts/recorder/parse-option-value.mjs",
  "scripts/recorder/run-bounded-command.mjs",
  "features/scorecard",
  "perf/budgets.json",
  ".github/workflows/real-call-proof.yml",
  "apps/api/internal/accessgrants",
  "apps/web/public",
  "apps/web/src/routeTree.gen.ts",
  "apps/web/src/docs/manifest.ts",
  "sdks/typescript/client/src",
  "sdks/typescript/client/package.json",
  "sdks/typescript/client/tsconfig.json",
  "pnpm-lock.yaml",
];
// plan-release-components runs `go list -deps` on the recorder commands, and the controller test asserts which API packages those binaries depend on, so any API Go source that is not a test can change that answer.
const isApiGoSource = (file) => file.endsWith(".go") && !file.endsWith("_test.go") && startsWithAny(file, ["apps/api/cmd", "apps/api/internal"]);
// The Sync modules the entry and Leave model anchors to, read from the canonical model
// registry (tools/formal/manifest.json) so this lane, the model workflow and the
// sync-entry-leave-formal skill share one list.
function formalSyncPaths(root) {
  const manifest = loadManifest(root);
  const model = manifest.models.find((model) => model.id === "sync-entry-leave" && model.ci === "gate");
  if (!model) throw new GatePlanningError("formal-manifest", 'tools/formal/manifest.json has no sync-entry-leave model with ci "gate"');
  return [...model.paths.map(pathPrefix), `tools/formal/${model.id}`, "tools/formal/tla2tools.sh", "tools/formal/manifest.json", "tools/formal/manifest.mjs"];
}
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
// API config tests and the recorder tests read env and Terraform files here, and the Sync gate runs the managed-episode
// proof validator. No workspace reads them, so they select those gates instead of a full gate.
const deploymentRoots = ["infrastructure/managed-episode", "infrastructure/nightly"];
// Nothing here is in a browser's page or in the local API, Sync and SFU the browser lanes start, so those lanes cannot fail on it.
// Add a path only after checking that apps/web/tests/dashboard, scripts/web-proof and scripts/dev do not read it.
const browserBlindPaths = ["scripts/diagnose-call", "scripts/releases", "apps/transcription-dispatcher", "infrastructure/observability", "infrastructure/recorder"];
// Their tests drive a real browser, so CI runs them in their own job with the browser installed.
const browserTestWorkspaceNames = new Set(["web", "@chalk/sdk-web-consumer-e2e"]);
const targetRoots = {
  web: ["web", "@q9labsai/chalk-react", "@chalk/sdk-web-consumer-e2e"],
  mobile: ["@q9labsai/chalk-mobile", "@q9labsai/chalk-react-native"],
};

export class GatePlanningError extends Error {
  constructor(reason, message, { target = null, details = [], suggestion = "pnpm run gate" } = {}) {
    super(message);
    this.name = "GatePlanningError";
    this.reason = reason;
    this.target = target;
    this.details = details;
    this.suggestion = suggestion;
  }
}

function normalizeFiles(files) {
  if (!Array.isArray(files)) throw new GatePlanningError("invalid-path", "Gate files must be a list of paths");
  const normalized = files.map((file) => {
    if (typeof file !== "string") throw new GatePlanningError("invalid-path", "Gate files must be strings");
    const canonical = file.replaceAll("\\", "/");
    if (!canonical || path.posix.isAbsolute(canonical) || /^[A-Za-z]:\//.test(canonical)) {
      throw new GatePlanningError("invalid-path", `Invalid gate path: ${file}`);
    }
    const segments = canonical.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new GatePlanningError("invalid-path", `Invalid gate path: ${file}`);
    }
    const normalizedPath = path.posix.normalize(canonical);
    if (normalizedPath !== canonical || normalizedPath === ".") {
      throw new GatePlanningError("invalid-path", `Invalid gate path: ${file}`);
    }
    return normalizedPath;
  });
  return [...new Set(normalized)].sort();
}

function isDocumentation(file) {
  return file.startsWith("scratchpad/") || [".md", ".mdx", ".txt"].includes(path.extname(file));
}

// A test file cannot change what the call page ships or what the dashboard engine drives.
function isTestFile(file) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) || /_test\.(?:go|exs?)$/u.test(file) || /(?:^|\/)apps\/sync\/test\//u.test(file);
}

function isExistingFile(file, root = repositoryRoot) {
  return existsSync(path.join(root, file));
}

function startsWithAny(file, prefixes) {
  return prefixes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`));
}

// narrow is true only for a pull request. The merge queue and local runs keep the wider rules, so a commit that lands has
// passed everything the Gate ran before this narrowing existed.
function isGateDefinition(file, narrow) {
  if (gateDataFiles.has(file) || isDocumentation(file)) return false;
  if (narrow && file.startsWith(".github/workflows/")) return gateWorkflowFiles.has(file);
  return gateDefinitionPaths.has(file) || gateDefinitionNames.has(path.posix.basename(file)) || gateDefinitionDirectories.some((directory) => file.startsWith(directory) || file.includes(`/${directory}`));
}

function isSyncReliabilityInput(file) {
  return (
    startsWithAny(file, ["apps/sync", "apps/api/db/migrations", "packages/whiteboard", "sdks/typescript/client/src/sync", "sdks/typescript/client/src/whiteboard"]) ||
    ["sdks/typescript/client/src/generated/sync.ts", "sdks/typescript/client/src/generated/whiteboard-v1.ts", "sdks/typescript/client/scripts/real-browser-sync.mjs", "contract/schema/sync-v1.json", "contract/schema/whiteboard-v1.json"].includes(file) ||
    file.startsWith("contract/schema/fixtures/sync-v1/")
  );
}

function isKnownPath(file, workspaces, narrow) {
  if (isGateDefinition(file, narrow)) return true;
  // No lane reads these, so a full gate would run the same lanes as the always-on ones.
  if (narrow && (startsWithAny(file, ["infrastructure/observability", "infrastructure/host-change-alert"]) || file === "e2e.config.ts")) return true;
  if (isDocumentation(file) || gateDataFiles.has(file) || workspaces.some((workspace) => startsWithAny(file, [workspace.directory]))) return true;
  if (startsWithAny(file, ["apps/api", "features/media/sfu", "features/scorecard", "perf", "apps/sync", "contract", "docs", "scripts", "infrastructure/recorder", ...deploymentRoots])) return true;
  if (file.startsWith(".github/") || file.startsWith(".agents/")) return true;
  if (["CHANGELOG.md", "LICENSE", "NOTICE", "README.md", "cspell.json", "features.json", "lefthook.yml", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "turbo.json"].includes(file)) return true;
  return [".gitignore", ".gitleaks.toml", ".gitleaksignore", ".npmrc", ".oxfmtrc.json"].includes(file);
}

function workspaceManifestPaths(root, snapshot = { mode: "worktree" }, environment = process.env) {
  let manifests;
  if (snapshot.mode === "ref") {
    manifests = gitLines(["ls-tree", "-r", "--name-only", snapshot.ref], { cwd: root, env: environment });
  } else {
    manifests = gitLines(snapshot.mode === "index" ? ["ls-files", "--cached"] : ["ls-files"], { cwd: root, env: environment });
  }
  return manifests.filter((manifest) => {
    const directory = path.posix.dirname(manifest);
    return manifest.endsWith("/package.json") && workspaceRoots.some((workspaceRoot) => startsWithAny(directory, [workspaceRoot]));
  });
}

function readWorkspaceManifest(root, manifest, snapshot, environment = process.env) {
  try {
    if (snapshot.mode === "ref") return execFileSync("git", ["show", `${snapshot.ref}:${manifest}`], { cwd: root, encoding: "utf8", env: environment });
    if (snapshot.mode === "index") return execFileSync("git", ["show", `:${manifest}`], { cwd: root, encoding: "utf8", env: environment });
    return readFileSync(path.join(root, manifest), "utf8");
  } catch (error) {
    throw new GatePlanningError("workspace-metadata", `Unable to read workspace manifest ${manifest}`, {
      details: [error instanceof Error ? error.message : String(error)],
    });
  }
}

function parseWorkspaceManifest(manifest, contents) {
  let packageJson;
  try {
    packageJson = JSON.parse(contents);
  } catch (error) {
    throw new GatePlanningError("workspace-metadata", `Malformed workspace manifest: ${manifest}`, {
      details: [error instanceof Error ? error.message : String(error)],
    });
  }
  if (packageJson === null || typeof packageJson !== "object" || Array.isArray(packageJson)) {
    throw new GatePlanningError("workspace-metadata", `Malformed workspace manifest: ${manifest}`);
  }
  if (typeof packageJson.name !== "string" || !packageJson.name) {
    throw new GatePlanningError("workspace-metadata", `Workspace manifest ${manifest} has no package name`);
  }
  const scripts = packageJson.scripts ?? {};
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts) || Object.values(scripts).some((value) => typeof value !== "string")) {
    throw new GatePlanningError("workspace-metadata", `Workspace manifest ${manifest} has malformed scripts`);
  }
  const dependencies = [];
  const dependencySpecs = [];
  for (const field of dependencyFields) {
    const values = packageJson[field];
    if (values === undefined) continue;
    if (values === null || typeof values !== "object" || Array.isArray(values)) {
      throw new GatePlanningError("workspace-metadata", `Workspace manifest ${manifest} has malformed ${field}`);
    }
    for (const [name, spec] of Object.entries(values)) {
      if (typeof spec !== "string") {
        throw new GatePlanningError("workspace-metadata", `Workspace manifest ${manifest} has malformed ${field}.${name}`);
      }
      dependencies.push(name);
      dependencySpecs.push({ name, spec });
    }
  }
  return {
    name: packageJson.name,
    directory: path.posix.dirname(manifest),
    scripts,
    dependencies: [...new Set(dependencies)],
    dependencySpecs,
    isPublic: packageJson.private !== true,
  };
}

export function discoverWorkspaces(root = repositoryRoot, options = {}) {
  const snapshot = options.snapshot ?? (options.mode ? options : { mode: "worktree" });
  const environment = options.environment ?? process.env;
  const manifests = workspaceManifestPaths(root, snapshot, environment);
  const workspaces = manifests.map((manifest) => parseWorkspaceManifest(manifest, readWorkspaceManifest(root, manifest, snapshot, environment)));
  const names = new Set();
  for (const workspace of workspaces) {
    if (names.has(workspace.name)) {
      throw new GatePlanningError("workspace-metadata", `Duplicate workspace name: ${workspace.name}`);
    }
    names.add(workspace.name);
  }
  for (const workspace of workspaces) {
    for (const dependency of workspace.dependencySpecs) {
      if (dependency.spec.startsWith("workspace:") && !names.has(dependency.name)) {
        throw new GatePlanningError("workspace-metadata", `Unresolved workspace dependency: ${workspace.name} -> ${dependency.name}`);
      }
    }
  }
  return workspaces.map(({ dependencySpecs, ...workspace }) => workspace).sort((left, right) => left.directory.localeCompare(right.directory));
}

function affectedWorkspaces(files, workspaces, selectAll) {
  const selected = new Set(selectAll ? workspaces.map((workspace) => workspace.name) : workspaces.filter((workspace) => files.some((file) => startsWithAny(file, [workspace.directory]) && !isDocumentation(file))).map((workspace) => workspace.name));

  let changed = true;
  while (changed) {
    changed = false;
    for (const workspace of workspaces) {
      if (selected.has(workspace.name) || !(workspace.dependencies ?? []).some((dependency) => selected.has(dependency))) continue;
      selected.add(workspace.name);
      changed = true;
    }
  }
  return workspaces.filter((workspace) => selected.has(workspace.name));
}

function validateWorkspaceCollection(workspaces) {
  if (!Array.isArray(workspaces)) {
    throw new GatePlanningError("workspace-metadata", "Workspace metadata must be a list");
  }
  const names = new Set();
  for (const workspace of workspaces) {
    if (workspace === null || typeof workspace !== "object" || Array.isArray(workspace) || typeof workspace.name !== "string" || !workspace.name || typeof workspace.directory !== "string" || !workspace.directory) {
      throw new GatePlanningError("workspace-metadata", "Malformed workspace metadata");
    }
    if (names.has(workspace.name)) {
      throw new GatePlanningError("workspace-metadata", `Duplicate workspace name: ${workspace.name}`);
    }
    names.add(workspace.name);
    if (workspace.scripts === null || (workspace.scripts !== undefined && (typeof workspace.scripts !== "object" || Array.isArray(workspace.scripts) || Object.values(workspace.scripts).some((value) => typeof value !== "string")))) {
      throw new GatePlanningError("workspace-metadata", `Workspace ${workspace.name} has malformed scripts`);
    }
    if (workspace.dependencies !== undefined && (!Array.isArray(workspace.dependencies) || workspace.dependencies.some((dependency) => typeof dependency !== "string"))) {
      throw new GatePlanningError("workspace-metadata", `Workspace ${workspace.name} has malformed dependencies`);
    }
  }
  return names;
}

function deriveTargetUniverse(target, workspaces) {
  const names = validateWorkspaceCollection(workspaces);
  const roots = targetRoots[target];
  const missing = roots.filter((root) => !names.has(root));
  if (missing.length > 0) {
    throw new GatePlanningError("missing-target-root", `Target ${target} is missing workspace roots`, {
      target,
      details: missing,
      suggestion: "pnpm run gate",
    });
  }
  const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
  const universe = new Set(roots);
  const pending = [...roots];
  while (pending.length > 0) {
    const name = pending.pop();
    const workspace = byName.get(name);
    for (const dependency of workspace.dependencies ?? []) {
      if (!names.has(dependency) || universe.has(dependency)) continue;
      universe.add(dependency);
      pending.push(dependency);
    }
  }
  return universe;
}

function normalizeTarget(target) {
  if (target === undefined || target === null) return null;
  if (target !== "web" && target !== "mobile") {
    throw new GatePlanningError("invalid-target", `Unknown shipment target: ${target}`, {
      target: String(target),
      details: ["Supported targets: web, mobile"],
      suggestion: "pnpm run gate",
    });
  }
  return target;
}

function filteredPnpmCommand(workspaces, script, trailingArguments = [], pnpmArguments = []) {
  const runnable = workspaces.filter((workspace) => workspace.scripts?.[script]);
  if (runnable.length === 0) return null;
  return ["pnpm", ...pnpmArguments, ...runnable.flatMap((workspace) => ["--filter", workspace.name]), "run", script, ...trailingArguments];
}

function workspaceBuildCommand(workspaces) {
  const runnable = workspaces.filter((workspace) => workspace.scripts?.build);
  if (runnable.length === 0) return null;
  return ["pnpm", "exec", "turbo", "run", "build", "--force", ...runnable.map((workspace) => `--filter=${workspace.name}...`)];
}

function task(id, label, selected, reason, plannedCommand, env = {}, fixedCount) {
  requireRegistered(id);
  // A lane that runs bash scripts or Linux services cannot start on Windows: it fails with one line that points to the Gate workflow.
  const command = plannedCommand && isWindows && plannedCommand[0] === "bash" ? ["node", "scripts/gates/needs-linux.mjs", id] : plannedCommand;
  // A demoted check still runs and reports; demoted.mjs turns its failure into a warning so it cannot fail a gate.
  const wrapped = command && demotion(id) ? ["node", "scripts/gates/demoted.mjs", `gate:${id}`, "--", ...command] : command;
  return { id, label, selected: Boolean(selected && wrapped), reason, command: wrapped, env, batches: wrapped ? commandBatches(wrapped, wrapped === plannedCommand ? (fixedCount ?? wrapped.length) : wrapped.length) : [] };
}

export function createGatePlan(files, options = {}) {
  const normalizedFiles = normalizeFiles(files);
  const snapshot = options.snapshot ?? { mode: "worktree" };
  const workspaces = options.workspaces ?? discoverWorkspaces(options.repositoryRoot ?? repositoryRoot, { snapshot });
  validateWorkspaceCollection(workspaces);
  const explicitFull = options.full === true;
  const target = normalizeTarget(options.target);
  // Selection is narrower on a pull request than in the merge queue. For any change beyond documentation and browserBlindPaths the
  // queue also runs the dashboard engine and the call lanes, so what a pull request skipped is proven before master receives it.
  const narrow = options.event === "pull_request";
  const mergeGroup = options.event === "merge_group";
  const gateDefinition = normalizedFiles.find((file) => isGateDefinition(file, narrow));
  const unknownPath = normalizedFiles.find((file) => !isKnownPath(file, workspaces, narrow));
  const full = explicitFull || Boolean(gateDefinition) || Boolean(unknownPath);
  const fullReason = explicitFull ? "--full requested" : gateDefinition ? `${gateDefinition} changes gate behavior` : unknownPath ? `${unknownPath} is not classified` : null;
  if (target && explicitFull) {
    throw new GatePlanningError("target-with-full", "A shipment target cannot be combined with --full", {
      target,
      suggestion: "pnpm run gate -- --full",
    });
  }
  if (target && full) {
    throw new GatePlanningError("full-required", "This change set cannot be narrowed safely", {
      target,
      details: [fullReason],
      suggestion: "pnpm run gate -- --full",
    });
  }
  const targetDependencyConfiguration = normalizedFiles.find((file) => file === "pnpm-lock.yaml");
  if (target && targetDependencyConfiguration) {
    throw new GatePlanningError("full-required", "Workspace dependency configuration cannot be narrowed", {
      target,
      details: [targetDependencyConfiguration],
      suggestion: "pnpm run gate -- --full",
    });
  }
  const nonDocumentationFiles = normalizedFiles.filter((file) => !isDocumentation(file));
  const dependencyChange = full || normalizedFiles.some((file) => dependencyBasenames.has(path.posix.basename(file)));
  const allJavaScript = full || normalizedFiles.includes("pnpm-lock.yaml") || normalizedFiles.includes("pnpm-workspace.yaml") || normalizedFiles.includes("turbo.json") || normalizedFiles.includes("package.json");
  const affected = affectedWorkspaces(nonDocumentationFiles, workspaces, allJavaScript);
  let selectedWorkspaces = affected;
  let excludedWorkspaces = [];
  if (target) {
    const webUniverse = deriveTargetUniverse("web", workspaces);
    const mobileUniverse = deriveTargetUniverse("mobile", workspaces);
    const oppositeUniverse = target === "web" ? mobileUniverse : webUniverse;
    const selectedUniverse = target === "web" ? webUniverse : mobileUniverse;
    const oppositeExclusive = new Set([...oppositeUniverse].filter((name) => !selectedUniverse.has(name)));
    const directIncompatible = workspaces.filter((workspace) => oppositeExclusive.has(workspace.name) && nonDocumentationFiles.some((file) => startsWithAny(file, [workspace.directory])));
    if (directIncompatible.length > 0) {
      const incompatiblePaths = nonDocumentationFiles.filter((file) => directIncompatible.some((workspace) => startsWithAny(file, [workspace.directory])));
      throw new GatePlanningError("target-mismatch", `Target ${target} is incompatible with directly changed workspaces`, {
        target,
        details: incompatiblePaths,
        suggestion: "pnpm run gate",
      });
    }
    excludedWorkspaces = affected.filter((workspace) => oppositeExclusive.has(workspace.name));
    selectedWorkspaces = affected.filter((workspace) => !oppositeExclusive.has(workspace.name));
  }
  const names = (selection) => selection.map((workspace) => workspace.name).join(", ");
  const selectedNames = names(selectedWorkspaces);
  const unitTestWorkspaces = selectedWorkspaces.filter((workspace) => !browserTestWorkspaceNames.has(workspace.name));
  const browserTestWorkspaces = selectedWorkspaces.filter((workspace) => browserTestWorkspaceNames.has(workspace.name));
  const workspaceConcurrency = `--workspace-concurrency=${options.workspaceConcurrency ?? 1}`;
  // The API's chalksfu conformance tests build and run the SFU from features/media/sfu.
  const isApiInput = (file) => startsWithAny(file, ["apps/api", "features/media/sfu", ...deploymentRoots]);
  // API tests run these production alert queries on the real schema and read their columns.
  const api = full || nonDocumentationFiles.some((file) => isApiInput(file) || ["state.sql", "recording-stalled.sql"].some((name) => file === `infrastructure/observability/production-alerts/${name}`));
  const queue = mergeGroup && nonDocumentationFiles.some((file) => !startsWithAny(file, browserBlindPaths));
  const shippedFiles = narrow ? nonDocumentationFiles.filter((file) => !isTestFile(file)) : nonDocumentationFiles;
  const dashboardEngine = queue || (narrow ? full || shippedFiles.some(isApiInput) || affectedWorkspaces(shippedFiles, workspaces, allJavaScript).some((workspace) => workspace.name === "web") : api || selectedWorkspaces.some((workspace) => workspace.name === "web"));
  // The refresh proof waits out the real five-minute media-access lifetime, so it is the longest job of a queue run. The queue
  // runs it for the inputs a pull request does: a merge group's diff holds every pull request ahead of it, so a commit that
  // changes those inputs still reaches it before master does.
  const dashboardRefresh = full || nonDocumentationFiles.some((file) => startsWithAny(file, ["apps/web/server", "apps/web/src/lib/dashboard", "apps/web/src/components/dashboard", "apps/web/tests/dashboard", "apps/api/internal/accessgrants", "scripts/gates/with-postgres.sh"]));
  // The board and annotation proofs drive the web build on the local stack. Include their test and engine inputs as well as shipped web inputs.
  const boardLocal = narrow ? full || affectedWorkspaces(shippedFiles, workspaces, allJavaScript).some((workspace) => workspace.name === "web") || nonDocumentationFiles.some((file) => startsWithAny(file, collaborationProofPaths)) : dashboardEngine;
  const sync = full || nonDocumentationFiles.some((file) => isSyncReliabilityInput(file) || startsWithAny(file, deploymentRoots));
  const contracts = full || api || nonDocumentationFiles.some((file) => startsWithAny(file, ["contract", "scripts/codegen", "scripts/contracts", "tools/contract-fixture-proof", "sdks/typescript/client/src/generated"]));
  // What the call-states page imports (traced from apps/web/src/call-states/main.tsx through vite.aliases.ts) plus the harness that drives it.
  const callUi =
    queue ||
    dependencyChange ||
    shippedFiles.some((file) =>
      startsWithAny(file, [
        "apps/web/src/call-states",
        "apps/web/src/components/space",
        "apps/web/src/components/privacy",
        "apps/web/src/lib",
        "apps/web/src/styles",
        "apps/web/src/styles.css",
        "apps/web/scripts",
        "apps/web/call-states.html",
        "perf/budgets.json",
        "features/scorecard/budgets.mjs",
        "features/scorecard/call-budgets.mjs",
        "apps/web/vite.aliases.ts",
        "apps/web/vite.call-states.config.ts",
        "apps/web/vite.call-performance.config.ts",
        "sdks/typescript/client",
        "sdks/typescript/react",
        "packages/ui",
        "packages/assets",
        "packages/facehash",
        "packages/whiteboard",
        "packages/transcript-language",
        "packages/recording-presentation",
      ]),
    );
  const recorder = full || nonDocumentationFiles.some((file) => startsWithAny(file, ["infrastructure/recorder", "scripts/recorder", ...deploymentRoots]));
  const diagnoseCall = full || normalizedFiles.some((file) => startsWithAny(file, DIAGNOSE_CALL_INPUTS));
  const proofBundle = full || normalizedFiles.some((file) => startsWithAny(file, proofTestRoots));
  // The SFU gate also runs for its Markdown: its README and AGENTS.md hold the service contract.
  const sfu = full || normalizedFiles.some((file) => startsWithAny(file, ["features/media/sfu"]));
  const sourceFiles = nonDocumentationFiles.filter((file) => sourceExtensions.has(path.extname(file)) && isExistingFile(file, options.repositoryRoot ?? repositoryRoot));
  const analysisInputs = full || sourceFiles.length > 0 || normalizedFiles.includes(analysisBaseline);
  const formattedFiles = normalizedFiles.filter((file) => formatExtensions.has(path.extname(file)) && isExistingFile(file, options.repositoryRoot ?? repositoryRoot));
  const publishableWorkspaces = selectedWorkspaces.filter((workspace) => workspace.isPublic && startsWithAny(workspace.directory, ["packages", "sdks/typescript"]));
  // CI runs the API and Sync gates as their own jobs and passes services: "external".
  const servicesExternal = options.services === "external";
  const serviceGates = servicesExternal ? [] : [api ? "apps/api/scripts/gate.sh" : null, sync ? "apps/sync/scripts/reliability-correctness" : null].filter(Boolean);
  const base = options.base ?? "origin/master";
  const scope = options.scope ?? "staged";
  const ratchetArgs = ratchetArgsFor({ scope, base, event: options.event, full: explicitFull });
  const fallowConfigChanged = normalizedFiles.includes(".fallowrc.json");
  const fallowCommand = explicitFull || fallowConfigChanged ? ["pnpm", "run", "static:fallow"] : scope === "staged" ? ["bash", "-lc", "git diff --cached --no-ext-diff --binary | pnpm exec fallow audit --diff-stdin"] : ["pnpm", "exec", "fallow", "audit", "--changed-since", base];
  const formatCommand = formattedFiles.length > 0 ? ["pnpm", "exec", "oxfmt", "--check", ...formattedFiles] : null;
  const astGrepFiles = nonDocumentationFiles.filter((file) => /\.(?:[cm]?[jt]sx?|json|ya?ml)$/u.test(file) && isExistingFile(file, options.repositoryRoot ?? repositoryRoot));
  const astGrepCommand = explicitFull || (full && scope !== "staged") ? ["node", "scripts/gates/ast-grep.mjs"] : astGrepFiles.length > 0 ? ["node", "scripts/gates/ast-grep.mjs", ...astGrepFiles] : null;
  const workflowGraph = full || nonDocumentationFiles.some((file) => startsWithAny(file, workflowGraphRoots));
  const releaseContracts = full || normalizedFiles.some((file) => startsWithAny(file, releaseContractRoots) || isApiGoSource(file));
  const registerInputs = full || nonDocumentationFiles.some((file) => startsWithAny(file, [".github/workflows", "scripts/gates", "perf/budgets.json", "gate.config.ts", "lefthook.yml"]));
  const formalSync = full || normalizedFiles.some((file) => startsWithAny(file, formalSyncPaths(options.repositoryRoot ?? repositoryRoot)));
  const typePolicy = full || dependencyChange || nonDocumentationFiles.some((file) => file === "scripts/gates/explicit-any-baseline.json" || /\.(?:[cm]?ts|tsx)$/u.test(file) || /(?:^|\/)tsconfig[^/]*\.json$/u.test(file));
  const mockCallInputs = full || dependencyChange || nonDocumentationFiles.some((file) => file === "scripts/gates/mock-call-baseline.json" || /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)__tests__\/.*\.[cm]?[jt]sx?)$/u.test(file));
  const reactTokens = full || dependencyChange || nonDocumentationFiles.some((file) => startsWithAny(file, ["sdks/typescript/react", "packages/ui/src/styles"]));
  const nativeQuality = full || dependencyChange || nonDocumentationFiles.some((file) => startsWithAny(file, ["sdks/typescript/react-native"]));
  const tasks = [
    task("self-test", "Test network isolation and gate selection", true, "always required", ["node", "scripts/test/run.mjs", "node", "--test", ...selfTestFiles]),
    task("feature-map", "Feature map coverage", true, "always required", ["node", "scripts/gates/feature-map.mjs"]),
    task("references", "Every script has a caller, every workflow path exists and every action is pinned", true, "always required", ["node", "scripts/gates/references.mjs"]),
    task("ratchets", "File size and copy counts do not rise", true, "always required", ["node", "scripts/gates/ratchets.mjs", ...ratchetArgs]),
    task("workflow-graph", "Workflow graph tests", workflowGraph, workflowGraph ? "workflow or scorecard inputs changed" : "no workflow or scorecard inputs changed", ["node", "scripts/test/run.mjs", "node", "--test", ...workflowGraphNodeTests]),
    task("release-contracts", "Release tests and plan contracts", releaseContracts, releaseContracts ? "release, managed-host or scorecard inputs changed" : "no release inputs changed", ["bash", "-c", 'TARGET_SHA="$(git rev-parse HEAD)" scripts/releases/check-contracts.sh --plan']),
    task("register", "Checks register is complete", registerInputs, registerInputs ? "workflow, gate, hook or budget inputs changed" : "no check inputs changed", [
      "bash",
      "-c",
      "node scripts/gates/check-register.mjs && node scripts/test/run.mjs node --test scripts/gates/check-register.test.mjs scripts/gates/demoted.test.mjs scripts/gates/ci-janitor.test.mjs",
    ]),
    task("hygiene", "Repository hygiene", true, "always required", ["pnpm", "run", "gate:hygiene"]),
    task("secrets", "Secret scan", true, "always required for the selected diff", ["node", "scripts/gates/gitleaks.mjs"], { GATE_SCOPE: explicitFull ? "full" : scope, GITLEAKS_BASE_REF: base }),
    task("generated", "Generated files are current", true, "always required", ["pnpm", "run", "check:generated"]),
    task("format", "Formatting", Boolean(formatCommand), full ? fullReason : `${formattedFiles.length} changed formattable file(s)`, formatCommand, {}, 4),
    task("oxlint", "JavaScript, TypeScript and test lint", true, "always required", ["pnpm", "run", "lint:oxlint"]),
    task("fallow", "Changed-code analysis", full || sourceFiles.length > 0 || fallowConfigChanged, full ? fullReason : fallowConfigChanged ? ".fallowrc.json changed" : `${sourceFiles.length} source file(s) changed`, fallowCommand),
    task("complexity", "No function above cyclomatic 15 beyond the baseline", analysisInputs, full ? fullReason : `${sourceFiles.length} source file(s) changed`, ["node", "scripts/gates/analysis.mjs", "complexity", ...ratchetArgs]),
    task("dead-code", "No new unreachable Go function", full || nonDocumentationFiles.some((file) => file === analysisBaseline || file.endsWith(".go")), full ? fullReason : "Go source or the analysis baseline changed", ["node", "scripts/gates/analysis.mjs", "dead-code", ...ratchetArgs]),
    task("duplication", "Clone count does not rise", analysisInputs, full ? fullReason : `${sourceFiles.length} source file(s) changed`, ["node", "scripts/gates/analysis.mjs", "duplication", ...ratchetArgs]),
    task("ast-grep", "Structural security and quality rules", Boolean(astGrepCommand), full ? fullReason : `${astGrepFiles.length} relevant file(s) changed`, astGrepCommand),
    task("formal-sync", "Sync entry and Leave model check", formalSync, formalSync ? "Sync entry or Leave inputs changed" : "Sync entry and Leave are unaffected", ["bash", "tools/formal/sync-entry-leave/run.sh"]),
    task("osv", "Dependency vulnerability scan", dependencyChange, dependencyChange ? "dependency inputs changed" : "no dependency inputs changed", ["bash", "scripts/gates/osv-scanner.sh"]),
    task(
      "services",
      "Service-backed API and Sync correctness gates",
      serviceGates.length > 0,
      serviceGates.length > 0 ? serviceGates.join(" and ") : servicesExternal ? "API and Sync run as separate CI jobs" : "API and Sync are unaffected",
      serviceGates.length > 0 ? ["bash", "scripts/gates/with-postgres.sh", ...serviceGates] : null,
    ),
    task("contracts", "Contract and generated SDK drift", contracts, contracts ? "contract producers or consumers changed" : "contracts are unaffected", ["pnpm", "run", "contract:check"]),
    task("syncpack", "Workspace dependency policy", dependencyChange, dependencyChange ? "workspace dependency inputs changed" : "workspace dependency inputs are unchanged", ["pnpm", "run", "deps:syncpack"]),
    task("types", "Affected workspace type checks", selectedWorkspaces.length > 0, selectedNames || "no affected workspace", filteredPnpmCommand(selectedWorkspaces, "check-types", [], [workspaceConcurrency, "--sort"])),
    task("explicit-any", "TypeScript any policies", typePolicy, typePolicy ? "TypeScript or dependency inputs changed" : "TypeScript is unaffected", ["bash", "-c", "node scripts/gates/implicit-any.mjs && node scripts/gates/explicit-any.mjs"]),
    task("mock-calls", "Assertions on mock calls may only shrink", mockCallInputs, mockCallInputs ? "test files or dependency inputs changed" : "test files are unaffected", ["node", "scripts/gates/mock-calls.mjs"], { GATE_BASE_REF: base }),
    task("react-tokens", "React design-token reach", reactTokens, reactTokens ? "React design-token inputs changed" : "React design tokens are unaffected", ["node", "sdks/typescript/react/scripts/check-token-reach.mjs"]),
    task("native-quality", "React Native design tokens and worklets", nativeQuality, nativeQuality ? "React Native inputs changed" : "React Native is unaffected", [
      "bash",
      "-c",
      "cd sdks/typescript/react-native && node scripts/check-tokenized-styles.mjs && node scripts/check-worklet-directives.mjs",
    ]),
    task("tests", "Selected runtime regression tests", unitTestWorkspaces.length > 0, names(unitTestWorkspaces) || "no affected workspace", filteredPnpmCommand(unitTestWorkspaces, "test", [], [workspaceConcurrency, "--sort"])),
    task("browser-tests", "Affected browser tests", browserTestWorkspaces.length > 0, names(browserTestWorkspaces) || "no affected browser test", filteredPnpmCommand(browserTestWorkspaces, "test")),
    task(
      "camera-proof",
      "Camera background browser proof (demoted, reports only)",
      browserTestWorkspaces.some((workspace) => workspace.name === "web"),
      "web is affected",
      filteredPnpmCommand(browserTestWorkspaces, "test:camera-proof"),
    ),
    task("dashboard-engine", "Dashboard against the real API and Pages runtime", dashboardEngine, dashboardEngine ? "dashboard or API inputs changed" : "dashboard engine is unaffected", ["bash", "apps/web/tests/dashboard/check-engine.sh", "http"]),
    task("dashboard-refresh", "Owner call across the real media-access lifetime", dashboardRefresh, dashboardRefresh ? "refresh inputs changed, or the merge queue" : "the dashboard refresh proof is unaffected", ["bash", "apps/web/tests/dashboard/check-engine.sh", "refresh"]),
    task("board-local", "Board and screen annotation proofs against the local stack", boardLocal, boardLocal ? "web or collaboration proof inputs changed, or the merge queue" : "the collaboration proofs are unaffected", ["bash", "apps/web/tests/dashboard/check-engine.sh", "board"]),
    task("build", "Affected workspace builds", selectedWorkspaces.length > 0, selectedNames || "no affected workspace", workspaceBuildCommand(selectedWorkspaces)),
    task("call-performance", "Call performance budgets", callUi, "call rendering inputs or full gate", ["node", "apps/web/scripts/check-call-performance.mjs", "--gate", "--bundle-only"]),
    task("call-leaks", "Call lifecycle leak budgets", callUi, "call lifecycle inputs or full gate", [
      "node",
      "apps/web/scripts/check-call-performance.mjs",
      "--gate",
      "--leaks-only",
      "--out",
      process.env.GATE_LANE_GROUP?.startsWith("call-leaks-") ? `artifacts/${process.env.GATE_LANE_GROUP}.json` : "artifacts/call-leaks.json",
      ...(process.env.GATE_LANE_GROUP?.startsWith("call-leaks-") ? ["--shard", `${process.env.GATE_LANE_GROUP.slice("call-leaks-".length)}/${CALL_LEAK_SHARDS}`] : []),
    ]),
    task("recorder", "Recorder infrastructure", recorder, recorder ? "recorder inputs changed" : "no recorder inputs changed", ["pnpm", "run", "recorder:gate"]),
    task("diagnose-call", "Call diagnosis joins every source by id", diagnoseCall, diagnoseCall ? "diagnosis, its thresholds, observability or an emitter of the rows it reads changed" : "call diagnosis is unaffected", ["node", "--test", ...DIAGNOSE_CALL_TESTS]),
    task("proof-bundle", "Proof scripts: unit tests and the bundle against the Leave baseline client", proofBundle, proofBundle ? "proof or client inputs changed" : "proof scripts are unaffected", ["node", "--test", "scripts/prod-proof/*.test.mjs", "scripts/web-proof/*.test.mjs"]),
    task("sfu", "SFU service Go module", sfu, sfu ? "SFU inputs changed" : "no SFU inputs changed", ["bash", "features/media/sfu/scripts/gate.sh"]),
    task(
      "publint",
      "Affected package publication layout",
      publishableWorkspaces.length > 0,
      publishableWorkspaces.map((workspace) => workspace.name).join(", ") || "no affected public package",
      publishableWorkspaces.length > 0 ? ["pnpm", ...publishableWorkspaces.flatMap((workspace) => ["--filter", workspace.name]), "exec", "publint"] : null,
    ),
    task(
      "attw",
      "Affected package TypeScript resolution",
      publishableWorkspaces.length > 0,
      publishableWorkspaces.map((workspace) => workspace.name).join(", ") || "no affected public package",
      publishableWorkspaces.length > 0 ? ["pnpm", ...publishableWorkspaces.flatMap((workspace) => ["--filter", workspace.name]), "exec", "attw", "--pack", "--config-path", path.join(options.repositoryRoot ?? repositoryRoot, ".attw.json")] : null,
    ),
  ];

  const source = options.source ?? (["merge base to HEAD", "ci"].includes(scope) ? "ci" : scope === "explicit" ? "explicit" : "staged");
  const mode = full ? "full" : target ? "targeted" : "automatic";
  return {
    files: normalizedFiles,
    full,
    fullReason,
    scope,
    base,
    mode,
    source,
    target,
    selectedWorkspaces,
    excludedWorkspaces,
    services: { api, sync },
    tasks,
  };
}

export function resolveGateTarget(environmentTarget, flagTarget) {
  if (environmentTarget && flagTarget && environmentTarget !== flagTarget) throw new Error("GATE_TARGET and --target must match");
  return environmentTarget ?? flagTarget;
}

function snapshotForScope(scope) {
  if (scope === "staged") return { mode: "index" };
  if (scope === "branch") return { mode: "ref", ref: "HEAD" };
  return { mode: "worktree" };
}

function workspaceConcurrencyFrom(value) {
  if (value === undefined) return 1;
  if (!/^[1-9]\d*$/u.test(value)) throw new GatePlanningError("invalid-concurrency", `GATE_WORKSPACE_CONCURRENCY must be a positive integer, not ${value}`);
  return Number(value);
}

export function gatePlanOptions(context, environment = process.env) {
  return {
    // q9gate marks every workflow file as gate behavior. The planner decides that itself, so a pull request that edits a release workflow keeps its narrow lanes.
    full: context.scope === "full",
    scope: context.scope === "branch" ? "merge base to HEAD" : "staged",
    base: context.base ?? environment.GATE_BASE_REF ?? "origin/master",
    target: resolveGateTarget(environment.GATE_TARGET, context.target),
    event: environment.GATE_EVENT ?? environment.GITHUB_EVENT_NAME,
    services: environment.GATE_SERVICES === "external" ? "external" : "local",
    snapshot: snapshotForScope(context.scope),
    workspaceConcurrency: workspaceConcurrencyFrom(environment.GATE_WORKSPACE_CONCURRENCY),
  };
}

export function laneEnvironment(laneId, taskEnv, changedFiles, explicitFiles) {
  const env = Object.entries(taskEnv).map(([name, value]) => ({ name, value }));
  if (laneId === "secrets" && explicitFiles) env.push({ name: "GATE_EXPLICIT_FILES", value: changedFiles.join("\n") });
  return env;
}

export function laneResult(laneId, result) {
  if (!result.failed) {
    // q9gate keeps a passing lane's output, so a demoted check's warning (scripts/gates/demoted.mjs) is printed here for Actions to see.
    for (const line of String(result.stdout ?? "").split("\n")) if (line.startsWith("::warning title=Demoted check ")) console.log(line);
    return { status: "passed" };
  }
  const message = [result.stdout, result.stderr].filter(Boolean).join("\n") || `${laneId} failed`;
  return { status: "failed", findings: [{ file: "gate.config.ts", rule: laneId, message }] };
}

export function emptyScopeResult(context, environment = process.env) {
  if (context.allChangedFiles.length > 0 || context.scope === "full" || environment.GATE_ALLOW_EMPTY === "1") return { status: "passed" };
  const used = context.scope === "branch" ? `branch scope against ${context.base ?? "the base ref"}` : `${context.scope} scope`;
  const message = [
    `Nothing is in scope (${used}), so every lane was skipped. This is not a pass.`,
    "Stage your changes, or pick another scope: `pnpm run gate -- --base origin/master` (branch), `pnpm run gate -- --files <path>`, or `pnpm run gate:full`.",
    "Set GATE_ALLOW_EMPTY=1 only when an empty scope is intended.",
  ].join("\n");
  return { status: "failed", findings: [{ file: "gate.config.ts", rule: "scope", message }] };
}

// CI runs the root gate as one job per lane group. Lanes that no group names run in the checks job, so a new lane
// cannot drop out of CI.
// timeoutMinutes is about 2.5x the p90 of the last 60 passed runs (9 Dec 2026, pnpm run ci:timings) and includes up to 12m of browser setup.
const CHECKS_TIMEOUT_MINUTES = 20;
const rootLaneGroups = {
  "browser-tests": { lanes: ["browser-tests", "camera-proof"], timeoutMinutes: 12, browser: true },
  "dashboard-engine": { lanes: ["dashboard-engine"], timeoutMinutes: 12, browser: false },
  "dashboard-refresh": { lanes: ["dashboard-refresh"], timeoutMinutes: 20, browser: true },
  "dashboard-board": { lanes: ["board-local"], timeoutMinutes: 15, browser: true },
  sfu: { lanes: ["sfu"], timeoutMinutes: 15, browser: false },
  ...Object.fromEntries(Array.from({ length: CALL_LEAK_SHARDS }, (_, index) => [`call-leaks-${index + 1}`, { lanes: ["call-leaks"], timeoutMinutes: 15, browser: true }])),
  build: { lanes: ["call-performance", "build", "publint", "attw"], timeoutMinutes: 18, browser: true },
  // The merge queue runs the leak journeys as this one job, so it pays for one runner start, install and browser setup instead of three.
  // Pull requests keep the shards. The timeout is the three shards' lane time plus one setup.
  "call-leaks": { lanes: ["call-leaks"], timeoutMinutes: 30, browser: true },
};
const groupNames = Object.keys(rootLaneGroups);

export function laneGroup(laneId) {
  return groupNames.find((group) => rootLaneGroups[group].lanes.includes(laneId)) ?? "checks";
}

export function laneGroupLanes(lanes, group) {
  if (group === undefined) return lanes;
  if (group !== "checks" && !Object.hasOwn(rootLaneGroups, group)) throw new GatePlanningError("invalid-lane-group", `Unknown lane group: ${group}`);
  return lanes.filter((lane) => (group === "checks" ? laneGroup(lane.id) === group : rootLaneGroups[group].lanes.includes(lane.id)));
}

// The checks group always runs; the other root groups and the service gates run only when the plan selects them.
export function ciJobs(files, options = {}) {
  const plan = createGatePlan(files, { scope: "merge base to HEAD", services: "external", ...options });
  const queue = options.event === "merge_group";
  const eventGroups = groupNames.filter((group) => (group === "call-leaks" ? queue : !(queue && group.startsWith("call-leaks-"))));
  const groups = eventGroups.filter((group) => plan.full || plan.tasks.some((task) => task.selected && rootLaneGroups[group].lanes.includes(task.id)));
  return { api: plan.services.api, sync: plan.services.sync, rootGroups: ["checks", ...groups], planFull: plan.full };
}

// What the Gate workflow needs to know about a group beyond its name, so the workflow keeps no copy of this table.
export const groupSettings = {
  timeoutMinutes: Object.fromEntries([["checks", CHECKS_TIMEOUT_MINUTES], ...groupNames.map((group) => [group, rootLaneGroups[group].timeoutMinutes])]),
  browserGroups: groupNames.filter((group) => rootLaneGroups[group].browser),
};

function changedFiles(base) {
  return gitLines(["diff", "--name-only", `${base}...HEAD`]);
}

// A merge queue group repeats the checks its pull request's own Gate run passed. A group is skipped when that run
// proved it and nothing master gained since (the drift) is an input of it. The drift is selected by input, with test
// files counting, so a change that only the queue's wider rules would have run is still run. The checks group, any drift
// that changes the Gate itself and any group that holds more than one pull request are never skipped. The queue's one
// leak job is skipped only when all three of the pull request's leak shards passed and none of them drifted.
export function shareProvenGroups(jobs, proof, drift) {
  if (jobs.full || jobs.planFull || drift.planFull || drift.entries !== 1) return { ...jobs, shared: [] };
  const proven = new Set(proof.rootGroups);
  const reusable = (group) => proven.has(group) && !drift.rootGroups.includes(group);
  const leaksReusable = Array.from({ length: CALL_LEAK_SHARDS }, (_, index) => `call-leaks-${index + 1}`).every(reusable);
  const skipped = (group) => group !== "checks" && (group.startsWith("call-leaks") ? leaksReusable : reusable(group));
  const sharedApi = jobs.api && proof.api && !drift.api;
  const sharedSync = jobs.sync && proof.sync && !drift.sync;
  return {
    ...jobs,
    api: jobs.api && !sharedApi,
    sync: jobs.sync && !sharedSync,
    rootGroups: jobs.rootGroups.filter((group) => !skipped(group)),
    shared: [...jobs.rootGroups.filter(skipped), ...(sharedApi ? ["api"] : []), ...(sharedSync ? ["sync"] : [])],
  };
}

// A selection that cannot be planned runs every job in full rather than skipping lanes. full tells the jobs to pass
// --full, because the base that broke the plan would break their own diff too. A register error is the exception:
// every lane would fail on the same throw, so it propagates and CI stops after this one job.
export function selectCiJobs(base, plan = ciJobs) {
  if (base === "--full") return { ...plan([], { full: true }), full: true };
  try {
    return { ...plan(changedFiles(base), { base, snapshot: { mode: "ref", ref: "HEAD" }, event: process.env.GATE_EVENT }), full: false };
  } catch (error) {
    if (error instanceof RegisterError) throw error;
    console.error(`::warning title=Gate job selection failed::Running every gate job in full. Selection against ${base} failed: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
    return { ...plan([], { full: true }), full: true };
  }
}

// Format is always on so documentation-only changes are still checked.
export const alwaysTaskIds = new Set(["self-test", "feature-map", "references", "ratchets", "hygiene", "secrets", "generated", "format", "oxlint"]);

// The proof file is untrusted input from an earlier run: any doubt about it means no sharing, never a skipped check.
function applyProof(jobs, base, proofPath) {
  try {
    const proof = JSON.parse(readFileSync(proofPath, "utf8"));
    const valid = typeof proof.base === "string" && /^[0-9a-f]{40}$/u.test(proof.base) && typeof proof.api === "boolean" && typeof proof.sync === "boolean" && Array.isArray(proof.rootGroups) && proof.rootGroups.every((group) => typeof group === "string");
    if (!valid) throw new GatePlanningError("invalid-proof", "The Gate proof is malformed");
    const driftFiles = gitLines(["diff", "--name-only", "--no-renames", proof.base, base]);
    // The proof belongs to one pull request; a group that holds more than one carries changes the proof never saw.
    const entries = Number(gitLines(["rev-list", "--count", `${base}..HEAD`])[0]);
    const drift = { ...ciJobs(driftFiles, { base, snapshot: { mode: "ref", ref: "HEAD" } }), entries };
    const shared = shareProvenGroups(jobs, proof, drift);
    console.error(`Shared with the pull request's Gate run (${driftFiles.length} files of drift since ${proof.base.slice(0, 12)}): ${shared.shared.join(", ") || "nothing"}`);
    return shared;
  } catch (error) {
    console.error(`::warning title=Gate proof not used::Running the full queue selection. ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
    return { ...jobs, shared: [] };
  }
}

if (import.meta.main) {
  const [flag, base, proofFlag, proofPath] = process.argv.slice(2);
  if (flag !== "--ci-jobs" || !base || (proofFlag !== undefined && (proofFlag !== "--proof" || !proofPath))) {
    console.error("Usage: chalk-gate-plan.mjs --ci-jobs <base-ref|--full> [--proof <file>]");
    process.exit(2);
  }
  let selected;
  try {
    selected = selectCiJobs(base);
  } catch (error) {
    if (!(error instanceof RegisterError)) throw error;
    // fatal=true tells the other Gate jobs not to run; the job still fails, so the Gate is red.
    console.error(`::error title=Gate task is not registered::${error.message}`);
    console.log("fatal=true");
    process.exit(1);
  }
  const jobs = proofPath && !selected.full ? applyProof(selected, base, proofPath) : selected;
  console.log(`api=${jobs.api}\nsync=${jobs.sync}\nroot_groups=${JSON.stringify(jobs.rootGroups)}\nfull=${jobs.full}`);
  console.log(`group_timeouts=${JSON.stringify(groupSettings.timeoutMinutes)}\nbrowser_groups=${JSON.stringify(groupSettings.browserGroups)}`);
}
