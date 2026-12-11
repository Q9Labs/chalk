import * as DigitalOcean from "@alchemy.run/digitalocean";
import * as Alchemist from "alchemy/Alchemist";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { SfuDroplet } from "../providers/digitalocean-sfu-droplet.ts";
import { entryFile, selectStack } from "../registry.ts";
import type { BootstrapRow } from "./deploy.ts";
import { reportFailure } from "./failure.ts";

// A new standing SFU node's first deploy may only create its Droplet and firewall: nothing to update, replace or delete.
export const sfuBootstrapMatches = (rows: ReadonlyArray<BootstrapRow>) => {
  const types = new Map([
    ["Node", SfuDroplet.Type],
    ["Firewall", DigitalOcean.Firewall.Type],
  ]);
  return rows.length === types.size && rows.every((row) => row.action === "create" && types.get(row.resource.FQN) === row.resource.Type);
};

// Creates a production SFU stack that has never existed, such as sfu-fra1, which the generic deploy refuses because it has
// no seeded state. It refuses any stack with saved state, so it can never touch a live node. Once it succeeds, mark the
// stack seeded in the registry, after which the generic deploy owns it.
const main = Effect.gen(function* () {
  const { target, stage } = selectStack(process.argv[2], process.argv[3]);
  if (target.directory !== "sfu" || stage.kind !== "production") return yield* Effect.die("Only a production SFU stack has this bootstrap");
  if (process.env.CHALK_SFU_PRODUCTION_BOOTSTRAP !== "approved") return yield* Effect.die("Production SFU bootstrap requires explicit CHALK_SFU_PRODUCTION_BOOTSTRAP=approved");
  const stack = yield* Alchemist.importStack(entryFile(target));
  const plan = yield* Alchemist.plan({ stack, stage: stage.name, operation: "deploy" });
  const store = yield* Effect.flatten(State).pipe(Effect.provide(plan.context));
  const identity = { stack: plan.stack.name, stage: plan.stack.stage };
  if ((yield* store.list(identity)).length || (yield* store.getOutput(identity)) !== undefined) return yield* Effect.die("This SFU stack already has state; resolve it explicitly instead of bootstrapping");
  if (plan.actions.length || Object.keys(plan.native.deletions).length) return yield* Effect.die("SFU bootstrap cannot contain actions or deletions");
  if (!sfuBootstrapMatches(Object.values(plan.native.resources))) return yield* Effect.die("SFU bootstrap must create exactly one SFU Droplet and its firewall");
  yield* Alchemist.apply(plan);
  process.stdout.write(`${JSON.stringify({ bootstrapped: true, stack: target.stackName, stage: stage.name })}\n`);
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(main.pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  reportFailure(result, "bootstrap");
}
