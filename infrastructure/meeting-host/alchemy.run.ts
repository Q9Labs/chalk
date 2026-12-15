import * as AWS from "@alchemy.run/aws";
import * as DigitalOcean from "@alchemy.run/digitalocean";
import * as DO from "@distilled.cloud/digitalocean";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { environment, providers, state } from "../platform/config.ts";
import { credential } from "../platform/credentials.ts";
import { productionStageName } from "../platform/stages.ts";
import { SfuDroplet, sfuClient, sfuDropletProvider } from "../providers/digitalocean-sfu-droplet.ts";
import { firewallConfig, loadConfig, renderCloudInit, stackOutput, trustAnchorBundle } from "./config.ts";

// The standing-droplet provider guards any long-lived node the same way: it never replaces, reprovisions or
// powers off a live host, and a CPU/RAM resize needs a drained, powered-off node and explicit approval.
const digitalocean = DigitalOcean.providers();
export default Alchemy.Stack(
  "meeting-host",
  {
    providers: Layer.mergeAll(providers, digitalocean, sfuDropletProvider.pipe(Layer.provide(digitalocean))),
    state,
  },
  Effect.gen(function* () {
    const stage = yield* environment;
    Schema.decodeUnknownSync(productionStageName)(stage);
    const config = yield* Effect.tryPromise(loadConfig);
    credential("DIGITALOCEAN_TOKEN");
    const keys = yield* DO.listSshKeys.items({ per_page: 200 }).pipe(Stream.runCollect);
    const matches = keys.filter((key) => key.name === config.ssh_key_name);
    const key = matches[0];
    if (matches.length !== 1 || !key) return yield* Effect.die("Expected exactly one existing operator SSH key; the stack never owns or creates it.");
    const name = `chalk-meeting-${config.environment}`;
    const node = yield* SfuDroplet("Node", {
      name,
      region: config.region,
      size: config.size,
      image: "ubuntu-24-04-x64",
      sshKeys: [key.id],
      tags: ["chalk-meeting", `chalk-meeting-${config.environment}`],
      monitoring: true,
      ipv6: false,
      backups: false,
      userData: yield* Effect.tryPromise(() => renderCloudInit(config)),
    }).pipe(RemovalPolicy.protect());
    yield* DigitalOcean.Firewall("Firewall", node.dropletId.pipe(Output.map((id) => firewallConfig(config, name, id)))).pipe(RemovalPolicy.protect());
    // Recorders reach recording-control on this address, so a replacement host takes it over without a DNS change.
    const address = yield* DigitalOcean.ReservedIp("Address", { region: config.region }).pipe(RemovalPolicy.protect());
    yield* DigitalOcean.ReservedIpAssignment("AddressAssignment", { ip: address.ip, dropletId: node.dropletId });
    // The host proves its identity with a certificate this CA signed and gets the same meeting node role the EC2
    // node has, so the recording KMS key policy, the renderer and dispatcher invoke policies stay unchanged.
    const anchor = yield* AWS.RolesAnywhere.TrustAnchor("TrustAnchor", {
      trustAnchorName: `chalk-${config.environment}-meeting-host`,
      certificateBundle: yield* Effect.tryPromise(() => trustAnchorBundle(config)),
      enabled: true,
    }).pipe(RemovalPolicy.protect());
    const profile = yield* AWS.RolesAnywhere.Profile("Profile", {
      profileName: `chalk-${config.environment}-meeting-host`,
      roleArns: [config.role_arn],
      duration: "12 hours",
      enabled: true,
    }).pipe(RemovalPolicy.protect());
    return Output.all(node.name, node.ipv4, node.dropletId, address.ip, anchor.trustAnchorArn, profile.profileArn).pipe(Output.map(([name, ipv4, dropletId, reservedIp, trustAnchorArn, profileArn]) => stackOutput({ name, ipv4, dropletId }, reservedIp, trustAnchorArn, profileArn)));
  }).pipe(Effect.provide(sfuClient), Effect.orDie),
);
