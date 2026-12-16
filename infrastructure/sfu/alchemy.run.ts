import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Alchemy from "alchemy";
import { sfuClient } from "../providers/digitalocean-sfu-droplet.ts";
import { standingDroplet, standingDropletStackOptions, standingDropletStage } from "../providers/standing-droplet-stack.ts";
import { loadConfig, firewallConfig, renderCloudInit, stackOutput } from "./config.ts";

// Each stack is one standing node; sfu-fra1 is the Frankfurt node that takes over from sfu-standby.
const sfuStacks = ["sfu", "sfu-standby", "sfu-fra1"];
const stack = process.env.CHALK_SFU_STACK ?? "sfu";
if (!sfuStacks.includes(stack)) throw new Error(`CHALK_SFU_STACK must be one of ${sfuStacks.join(", ")}.`);
export default Alchemy.Stack(
  stack,
  standingDropletStackOptions,
  Effect.gen(function* () {
    const stage = yield* standingDropletStage;
    const config = yield* Effect.tryPromise(loadConfig);
    if (config.environment !== (stage === "nightly" ? "staging" : "production")) return yield* Effect.die("SFU environment must match the Alchemy stage (nightly maps to staging).");
    if (stack === "sfu-fra1" && config.region !== "fra1") return yield* Effect.die("The sfu-fra1 stack runs in fra1; set region to fra1 in its inputs.");
    const node = yield* standingDroplet({
      name: `chalk-sfu-${config.environment}${stack.slice("sfu".length)}`,
      region: config.region,
      size: config.size,
      tags: ["chalk-sfu", config.environment === "production" ? "chalk-sfu-prod" : "chalk-sfu-staging"],
      sshKeyName: config.ssh_key_name,
      userData: yield* Effect.tryPromise(() => renderCloudInit(config)),
      firewall: (name, id) => firewallConfig(config, name, id),
    });
    return Output.all(node.name, node.ipv4, node.dropletId).pipe(Output.map(([name, ipv4, dropletId]) => stackOutput({ name, ipv4, dropletId })));
  }).pipe(Effect.provide(sfuClient), Effect.orDie),
);
