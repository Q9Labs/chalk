import * as Alchemist from "alchemy/Alchemist";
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

const main = Effect.gen(function* () {
  const { target, stage } = selectStack(process.argv[2], process.argv[3]);
  if (target.stackName !== "document-renderer" || stage.kind !== "production") return yield* Effect.die("Only document-renderer production has a bootstrap command");
  if (process.env.CHALK_DOCUMENT_RENDERER_PRODUCTION_BOOTSTRAP !== "approved") return yield* Effect.die("Production renderer bootstrap requires explicit CHALK_DOCUMENT_RENDERER_PRODUCTION_BOOTSTRAP=approved");
  const stack = yield* Alchemist.importStack(entryFile(target));
  const plan = yield* Alchemist.plan({ stack, stage: stage.name, operation: "deploy" });
  const store = yield* Effect.flatten(State).pipe(Effect.provide(plan.context));
  const identity = { stack: plan.stack.name, stage: plan.stack.stage };
  if ((yield* store.list(identity)).length || (yield* store.getOutput(identity)) !== undefined) return yield* Effect.die("Production renderer stage already has state; use the managed release driver");
  if (plan.actions.length || Object.keys(plan.native.deletions).length) return yield* Effect.die("Production renderer bootstrap cannot contain actions or deletions");
  const resources = Object.values(plan.native.resources);
  const names = resources.map((row) => row.resource.FQN).sort();
  const required = Object.keys(expectedTypes).filter((name) => name !== "ControlApiPermission" && name !== "ControlApiInvokePolicy").sort();
  const allowed = Object.keys(expectedTypes).sort();
  if (names.some((name) => !allowed.includes(name)) || required.some((name) => !names.includes(name))) return yield* Effect.die(`Production renderer bootstrap resource set must be ${required.join(",")} plus the optional invoke permission/policy`);
  if (resources.some((row) => row.action !== "create" || row.resource.Type !== expectedTypes[row.resource.FQN])) return yield* Effect.die("Production renderer bootstrap must be a complete create-only plan");
  yield* Alchemist.apply(plan);
  const second = yield* Alchemist.plan({ stack, stage: stage.name, operation: "deploy" });
  if (Object.keys(second.native.deletions).length || Object.values(second.native.resources).some((row) => row.action !== "noop")) return yield* Effect.die("Production renderer bootstrap did not converge; state saved, no retry without review");
  process.stdout.write(`${JSON.stringify({ bootstrapped: true, stack: target.stackName, stage: stage.name })}\n`);
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(main.pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  reportFailure(result, "bootstrap");
}
