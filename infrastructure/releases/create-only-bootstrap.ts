import * as Alchemist from "alchemy/Alchemist";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { entryFile, selectStack } from "../registry.ts";
import type { BootstrapRow } from "./deploy.ts";
import { reportFailure } from "./failure.ts";

// True when the plan creates exactly these resources, keyed by logical name, and updates, replaces or deletes nothing.
export const createsExactly = (types: ReadonlyMap<string, string>, rows: ReadonlyArray<BootstrapRow>) => rows.length === types.size && rows.every((row) => row.action === "create" && types.get(row.resource.FQN) === row.resource.Type);

// Plans a deploy of the selected stack and opens its saved state, for a bootstrap to check before it applies anything.
export const planProductionBootstrap = (target: ReturnType<typeof selectStack>["target"], stage: string) =>
  Effect.gen(function* () {
    const stack = yield* Alchemist.importStack(entryFile(target));
    const plan = yield* Alchemist.plan({ stack, stage, operation: "deploy" });
    const store = yield* Effect.flatten(State).pipe(Effect.provide(plan.context));
    return { plan, store, identity: { stack: plan.stack.name, stage: plan.stack.stage } };
  });

interface CreateOnlyBootstrap {
  directory: string;
  approval: string;
  label: string;
  resources: string;
  types: ReadonlyMap<string, string>;
}

// Creates a production stack that has never existed, which the generic deploy refuses because it has no seeded state.
// It refuses any stack with saved state, so it can never touch a live node. Once it succeeds, mark the stack seeded in
// the registry, after which the generic deploy owns it.
export const runCreateOnlyBootstrap = async (options: CreateOnlyBootstrap) => {
  const main = Effect.gen(function* () {
    const { target, stage } = selectStack(process.argv[2], process.argv[3]);
    if (target.directory !== options.directory || stage.kind !== "production") return yield* Effect.die(`Only a production ${options.label} stack has this bootstrap`);
    if (process.env[options.approval] !== "approved") return yield* Effect.die(`Production ${options.label} bootstrap requires explicit ${options.approval}=approved`);
    const { plan, store, identity } = yield* planProductionBootstrap(target, stage.name);
    if ((yield* store.list(identity)).length || (yield* store.getOutput(identity)) !== undefined) return yield* Effect.die(`This ${options.label} stack already has state; resolve it explicitly instead of bootstrapping`);
    if (plan.actions.length || Object.keys(plan.native.deletions).length) return yield* Effect.die(`${options.label} bootstrap cannot contain actions or deletions`);
    if (!createsExactly(options.types, Object.values(plan.native.resources))) return yield* Effect.die(`${options.label} bootstrap must create exactly ${options.resources}`);
    yield* Alchemist.apply(plan);
    process.stdout.write(`${JSON.stringify({ bootstrapped: true, stack: target.stackName, stage: stage.name })}\n`);
  });
  const result = await Effect.runPromiseExit(main.pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  reportFailure(result, "bootstrap");
};
