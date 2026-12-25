import { defineGate, lanes } from "@q9labsai/gates";
import { gateTaskIds } from "./scripts/gates/register.mjs";
import { runBatches } from "./scripts/gates/command-batches.mjs";
import { alwaysTaskIds, createGatePlan, emptyScopeResult, gatePlanOptions, laneEnvironment, laneGroupLanes, laneResult, workspaceRoots } from "./scripts/gates/chalk-gate-plan.mjs";

// The checks register lists the lanes in run order; a lane without an entry cannot be planned.
const taskIds = gateTaskIds();
// Format is always on so documentation-only changes are still checked.
// Raw color, spacing, radius, font-size and shadow values may only shrink. theme/tokens.ts defines the tokens.
const designTokenOptions = {
  baselinePath: "scripts/gates/design-tokens-baseline.json",
  roots: ["apps/web/src", "packages/ui/src", "sdks/typescript/react/src", "sdks/typescript/react-native/src", "apps/mobile"],
  ignore: ["**/theme/tokens.ts"],
};
const sharedTargetRoots = ["apps/api", "apps/sync", "apps/recording-renderer", "apps/transcription-dispatcher", "contract", "docs", "infrastructure", "packages", "scratchpad", "scripts", "sdks/typescript", "tools", "AGENTS.md", "CHANGELOG.md", "GLOSSARY.md", "README.md", "design.md", "theory.md"];
const explicitFiles = process.env.GATE_FILES !== undefined || process.argv.some((argument) => argument === "--files" || argument.startsWith("--files="));

type GateContext = { allChangedFiles: readonly string[]; scope: string; classification: { fullRequired: boolean }; target: string | undefined; base?: string };

// Every lane asks for the plan, and building it reads each workspace manifest through git. The runner hands all lanes
// one context object, so the plan is built once per context instead of once per lane.
const plans = new WeakMap<GateContext, ReturnType<typeof createGatePlan>>();

function chalkPlan(context: GateContext) {
  const known = plans.get(context);
  if (known) return known;
  const plan = createGatePlan([...context.allChangedFiles], gatePlanOptions(context));
  plans.set(context, plan);
  return plan;
}

const namedLane = process.argv.some((argument) => argument.startsWith("--lane"));

// q9gate starts every lane for any file under scripts/gates or .github/workflows, documentation included. The planner
// decides instead, except that a lane named with --lane always runs.
function laneTask(context: GateContext, id: string) {
  return chalkPlan(context).tasks.find((task) => task.id === id && task.command && (task.selected || namedLane));
}

// An exclusive lane runs alone: it binds a port, writes a shared output (build artifacts, packed tarballs), or
// saturates the machine (vitest workers, the dashboard stack). Every other lane only reads the worktree and git
// state or writes to its own temp dir, so the checks group runs it through the worker pool.
const exclusiveLaneIds = new Set(["services", "tests", "browser-tests", "camera-proof", "dashboard-engine", "dashboard-refresh", "board-local", "sfu", "call-leaks", "build", "call-performance", "publint", "attw"]);

const chalkLanes = taskIds.map((id) =>
  lanes.custom({
    id,
    title: `Chalk ${id}`,
    exclusive: exclusiveLaneIds.has(id),
    triggers: alwaysTaskIds.has(id) ? "always" : (context) => chalkPlan(context).tasks.some((task) => task.id === id && task.selected),
    run: async (context) => {
      const task = laneTask(context, id);
      if (!task) return { status: "skipped" };
      const env = laneEnvironment(id, task.env, context.allChangedFiles, explicitFiles);
      // A long file list runs as several commands so no single one overflows a Windows command line.
      const result = await runBatches((command, args, options) => context.exec(command, args, options), task.batches, { cwd: context.repoRoot, env });
      return laneResult(id, result);
    },
  }),
);

// q9gate skips every lane when nothing is in scope and still exits 0. That is not a pass.
const emptyScopeLane = lanes.custom({
  id: "scope",
  title: "Chalk non-empty scope",
  exclusive: true,
  triggers: (context) => context.allChangedFiles.length === 0,
  run: async (context) => emptyScopeResult(context),
});

export default defineGate({
  workspaceRoots,
  targets: { web: ["apps/web", ...sharedTargetRoots], mobile: ["apps/mobile", ...sharedTargetRoots] },
  classifiers: {
    docs: ["*.md", "*.mdx", "*.txt"],
    gateDefinition: [".dependency-cruiser.cjs"],
    // Every path counts as source to q9gate. Chalk's planner maps paths to workspaces and fails closed on unknown
    // paths itself, so q9gate does not force a full gate for every JSON, CSS, or image change.
    source: ["*", "**/.*"],
    dependency: ["go.mod", "go.sum", "mix.exs", "mix.lock"],
    infra: ["infrastructure/"],
    contract: ["contract/"],
  },
  // CI runs three lanes at once; commit.mjs --local sets GATE_LANE_CONCURRENCY from the machine's size.
  concurrency: Number(process.env.GATE_LANE_CONCURRENCY ?? 3),
  // CI sets GATE_LANE_GROUP to run one lane group per job.
  lanes: laneGroupLanes([emptyScopeLane, ...chalkLanes, lanes.depcruise({ config: ".dependency-cruiser.cjs", source: "." }), lanes.designTokens(designTokenOptions)], process.env.GATE_LANE_GROUP),
});
