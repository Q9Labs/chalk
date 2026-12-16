import * as DigitalOcean from "@alchemy.run/digitalocean";
import * as DO from "@distilled.cloud/digitalocean";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { environment, providers, state } from "../platform/config.ts";
import { credential } from "../platform/credentials.ts";
import { productionStageName } from "../platform/stages.ts";
import { SfuDroplet, sfuDropletProvider } from "./digitalocean-sfu-droplet.ts";

const digitalocean = DigitalOcean.providers();
// A stack built around one standing Droplet (an SFU node or the meeting host). The standing-droplet provider never
// replaces, reprovisions or powers off a live host, and a CPU/RAM resize needs a drained, powered-off node and approval.
export const standingDropletStackOptions = {
  providers: Layer.mergeAll(providers, digitalocean, sfuDropletProvider.pipe(Layer.provide(digitalocean))),
  state,
};

// The production-only stage these stacks accept; nightly is the staging SFU.
export const standingDropletStage = Effect.gen(function* () {
  const stage = yield* environment;
  Schema.decodeUnknownSync(productionStageName)(stage);
  return stage;
});

interface StandingDropletInput {
  name: string;
  region: DigitalOcean.DropletProps["region"];
  size: DigitalOcean.DropletProps["size"];
  tags: string[];
  sshKeyName: string;
  userData: string;
  firewall: (name: string, dropletId: number) => DigitalOcean.FirewallProps;
}

// The protected Droplet and its firewall. The operator SSH key must already exist under exactly one name; the stack
// never owns or creates it.
export const standingDroplet = (input: StandingDropletInput) =>
  Effect.gen(function* () {
    credential("DIGITALOCEAN_TOKEN");
    const keys = yield* DO.listSshKeys.items({ per_page: 200 }).pipe(Stream.runCollect);
    const matches = keys.filter((key) => key.name === input.sshKeyName);
    const key = matches[0];
    if (matches.length !== 1 || !key) return yield* Effect.die("Expected exactly one existing operator SSH key; the stack never owns or creates it.");
    const node = yield* SfuDroplet("Node", {
      name: input.name,
      region: input.region,
      size: input.size,
      image: "ubuntu-24-04-x64",
      sshKeys: [key.id],
      tags: input.tags,
      monitoring: true,
      ipv6: false,
      backups: false,
      userData: input.userData,
    }).pipe(RemovalPolicy.protect());
    yield* DigitalOcean.Firewall("Firewall", node.dropletId.pipe(Output.map((id) => input.firewall(input.name, id)))).pipe(RemovalPolicy.protect());
    return node;
  });
