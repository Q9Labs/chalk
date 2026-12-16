import * as AWS from "@alchemy.run/aws";
import * as DigitalOcean from "@alchemy.run/digitalocean";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Alchemy from "alchemy";
import { sfuClient } from "../providers/digitalocean-sfu-droplet.ts";
import { standingDroplet, standingDropletStackOptions, standingDropletStage } from "../providers/standing-droplet-stack.ts";
import { firewallConfig, loadConfig, renderCloudInit, stackOutput, trustAnchorBundle } from "./config.ts";

export default Alchemy.Stack(
  "meeting-host",
  standingDropletStackOptions,
  Effect.gen(function* () {
    yield* standingDropletStage;
    const config = yield* Effect.tryPromise(loadConfig);
    const node = yield* standingDroplet({
      name: `chalk-meeting-${config.environment}`,
      region: config.region,
      size: config.size,
      tags: ["chalk-meeting", `chalk-meeting-${config.environment}`],
      sshKeyName: config.ssh_key_name,
      userData: yield* Effect.tryPromise(() => renderCloudInit(config)),
      firewall: (name, id) => firewallConfig(config, name, id),
    });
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
