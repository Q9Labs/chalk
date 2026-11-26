import * as Alchemist from "alchemy/Alchemist";
import * as NativePlan from "alchemy/Plan";
import { Stack } from "alchemy/Stack";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { entryFile, selectStack } from "../registry.ts";
import { reportFailure } from "./failure.ts";

const expectedTypes: Record<string, string> = {
  ExecutionRole: "AWS.IAM.Role",
  Logs: "AWS.Logs.LogGroup",
  Function: "Chalk.Lambda.VersionedFunction",
  ControlApiPermission: "AWS.Lambda.Permission",
  ControlApiInvokePolicy: "Chalk.IAM.RoleInlinePolicy",
  Errors: "AWS.CloudWatch.Alarm",
  Throttles: "AWS.CloudWatch.Alarm",
  AsyncEventsDropped: "AWS.CloudWatch.Alarm",
};


export type BootstrapResourceRow = { readonly action: string; readonly resource: { readonly FQN: string; readonly Type: string } };

export function validateBootstrapResources(resources: readonly BootstrapResourceRow[], resumed: boolean): void {
  const names = resources.map((row) => row.resource.FQN).sort();
  const required = Object.keys(expectedTypes).filter((name) => name !== "ControlApiPermission" && name !== "ControlApiInvokePolicy").sort();
  const allowed = Object.keys(expectedTypes).sort();
  if (names.some((name) => !allowed.includes(name)) || required.some((name) => !names.includes(name))) throw new Error(`Production renderer bootstrap resource set must be ${required.join(",")} plus the optional invoke permission/policy`);
  const actions = resumed ? ["create", "noop", "update"] : ["create"];
  if (resources.some((row) => !actions.includes(row.action) || row.resource.Type !== expectedTypes[row.resource.FQN])) {
    throw new Error(resumed ? "Production renderer bootstrap resume may only create missing resources or finish/update interrupted resources" : "Production renderer bootstrap must be a complete create-only plan");
  }
}

const main = Effect.gen(function* () {
  const { target, stage } = selectStack(process.argv[2], process.argv[3]);
  if (target.stackName !== "document-renderer" || stage.kind !== "production") return yield* Effect.die("Only document-renderer production has a bootstrap command");
  if (process.env.CHALK_DOCUMENT_RENDERER_PRODUCTION_BOOTSTRAP !== "approved") return yield* Effect.die("Production renderer bootstrap requires explicit CHALK_DOCUMENT_RENDERER_PRODUCTION_BOOTSTRAP=approved");
  const stack = yield* Alchemist.importStack(entryFile(target));
  const plan = yield* Alchemist.plan({ stack, stage: stage.name, operation: "deploy" });
  const store = yield* Effect.flatten(State).pipe(Effect.provide(plan.context));
  const identity = { stack: plan.stack.name, stage: plan.stack.stage };
  const resumed = (yield* store.list(identity)).length > 0 || (yield* store.getOutput(identity)) !== undefined;
  if (plan.actions.length || Object.keys(plan.native.deletions).length) return yield* Effect.die("Production renderer bootstrap cannot contain actions or deletions");
  const resources = Object.values(plan.native.resources);
  const validation = Effect.try(() => validateBootstrapResources(resources, resumed));
  yield* validation;
  yield* Alchemist.apply(plan);
  const declared = yield* Stack.pipe(Effect.provide(plan.context));
  const second = yield* NativePlan.make({ ...declared, output: plan.native.output }).pipe(Effect.provide(plan.context));
  if (Object.keys(second.deletions).length || Object.values(second.resources).some((row) => row.action !== "noop")) return yield* Effect.die("Production renderer bootstrap did not converge; state saved, no retry without review");
  process.stdout.write(`${JSON.stringify({ bootstrapped: true, resumed, stack: target.stackName, stage: stage.name })}\n`);
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(main.pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  reportFailure(result, "bootstrap");
}
