import * as DigitalOcean from "@alchemy.run/digitalocean";
import * as DO from "@distilled.cloud/digitalocean";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { productionStageName } from "../platform/stages.ts";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { credential } from "../platform/credentials.ts";
import { environment, providers, state } from "../platform/config.ts";
import { SfuDroplet, sfuClient, sfuDropletProvider } from "../providers/digitalocean-sfu-droplet.ts";
import { loadConfig, firewallConfig, renderCloudInit, stackOutput } from "./config.ts";

const digitalocean = DigitalOcean.providers();
// Each stack is one standing node; sfu-fra1 is the Frankfurt node that takes over from sfu-standby.
const sfuStacks = ["sfu", "sfu-standby", "sfu-fra1"];
const stack = process.env.CHALK_SFU_STACK ?? "sfu";
if (!sfuStacks.includes(stack)) throw new Error(`CHALK_SFU_STACK must be one of ${sfuStacks.join(", ")}.`);
export default Alchemy.Stack(
  stack,
  {
    providers: Layer.mergeAll(providers, digitalocean, sfuDropletProvider.pipe(Layer.provide(digitalocean))),
    state,
  },
  Effect.gen(function* () {
    const stage = yield* environment;
    Schema.decodeUnknownSync(productionStageName)(stage);
    const config = yield* Effect.tryPromise(loadConfig);
    if (config.environment !== (stage === "nightly" ? "staging" : "production")) return yield* Effect.die("SFU environment must match the Alchemy stage (nightly maps to staging).");
    if (stack === "sfu-fra1" && config.region !== "fra1") return yield* Effect.die("The sfu-fra1 stack runs in fra1; set region to fra1 in its inputs.");
    credential("DIGITALOCEAN_TOKEN");
    const keys = yield* DO.listSshKeys.items({ per_page: 200 }).pipe(Stream.runCollect);
    const matches = keys.filter((key) => key.name === config.ssh_key_name);
    const key = matches[0];
    if (matches.length !== 1 || !key) return yield* Effect.die("Expected exactly one existing operator SSH key; the stack never owns or creates it.");
    const name = `chalk-sfu-${config.environment}${stack.slice("sfu".length)}`;
    const node = yield* SfuDroplet("Node", {
      name,
      region: config.region,
      size: config.size,
      image: "ubuntu-24-04-x64",
      sshKeys: [key.id],
      tags: ["chalk-sfu", config.environment === "production" ? "chalk-sfu-prod" : "chalk-sfu-staging"],
      monitoring: true,
      ipv6: false,
      backups: false,
      userData: yield* Effect.tryPromise(() => renderCloudInit(config)),
    }).pipe(RemovalPolicy.protect());
    yield* DigitalOcean.Firewall("Firewall", node.dropletId.pipe(Output.map((id) => firewallConfig(config, name, id)))).pipe(RemovalPolicy.protect());
    return Output.all(node.name, node.ipv4, node.dropletId).pipe(Output.map(([name, ipv4, dropletId]) => stackOutput({ name, ipv4, dropletId })));
  }).pipe(Effect.provide(sfuClient), Effect.orDie),
);
