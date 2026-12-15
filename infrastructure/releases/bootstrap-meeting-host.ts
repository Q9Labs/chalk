import * as AWS from "@alchemy.run/aws";
import * as DigitalOcean from "@alchemy.run/digitalocean";
import * as Alchemist from "alchemy/Alchemist";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { SfuDroplet } from "../providers/digitalocean-sfu-droplet.ts";
import { entryFile, selectStack } from "../registry.ts";
import type { BootstrapRow } from "./deploy.ts";
import { reportFailure } from "./failure.ts";

// The meeting host's first deploy may only create its Droplet, firewall, reserved address and Roles Anywhere
// identity: nothing to update, replace or delete.
const types = new Map([
  ["Node", SfuDroplet.Type],
  ["Firewall", DigitalOcean.Firewall.Type],
  ["Address", DigitalOcean.ReservedIp.Type],
  ["AddressAssignment", DigitalOcean.ReservedIpAssignment.Type],
  ["TrustAnchor", AWS.RolesAnywhere.TrustAnchor.Type],
  ["Profile", AWS.RolesAnywhere.Profile.Type],
]);
export const meetingHostBootstrapMatches = (rows: ReadonlyArray<BootstrapRow>) => rows.length === types.size && rows.every((row) => row.action === "create" && types.get(row.resource.FQN) === row.resource.Type);

// Creates the production meeting host once. It refuses any saved state, so it can never touch a live node; after it
// succeeds, mark the stack seeded in the registry and the generic deploy owns it.
const main = Effect.gen(function* () {
  const { target, stage } = selectStack(process.argv[2], process.argv[3]);
  if (target.directory !== "meeting-host" || stage.kind !== "production") return yield* Effect.die("Only the production meeting host has this bootstrap");
  if (process.env.CHALK_MEETING_HOST_PRODUCTION_BOOTSTRAP !== "approved") return yield* Effect.die("Production meeting host bootstrap requires explicit CHALK_MEETING_HOST_PRODUCTION_BOOTSTRAP=approved");
  const stack = yield* Alchemist.importStack(entryFile(target));
  const plan = yield* Alchemist.plan({ stack, stage: stage.name, operation: "deploy" });
  const store = yield* Effect.flatten(State).pipe(Effect.provide(plan.context));
  const identity = { stack: plan.stack.name, stage: plan.stack.stage };
  if ((yield* store.list(identity)).length || (yield* store.getOutput(identity)) !== undefined) return yield* Effect.die("The meeting host stack already has state; resolve it explicitly instead of bootstrapping");
  if (plan.actions.length || Object.keys(plan.native.deletions).length) return yield* Effect.die("Meeting host bootstrap cannot contain actions or deletions");
  if (!meetingHostBootstrapMatches(Object.values(plan.native.resources))) return yield* Effect.die("Meeting host bootstrap must create exactly its Droplet, firewall, reserved address and Roles Anywhere identity");
  yield* Alchemist.apply(plan);
  process.stdout.write(`${JSON.stringify({ bootstrapped: true, stack: target.stackName, stage: stage.name })}\n`);
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(main.pipe(Effect.provide(Alchemist.layer()), Effect.scoped));
  reportFailure(result, "bootstrap");
}
