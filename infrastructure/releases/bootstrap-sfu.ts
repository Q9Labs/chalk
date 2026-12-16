import * as DigitalOcean from "@alchemy.run/digitalocean";
import type { BootstrapRow } from "./deploy.ts";
import { SfuDroplet } from "../providers/digitalocean-sfu-droplet.ts";
import { createsExactly, runCreateOnlyBootstrap } from "./create-only-bootstrap.ts";

// A new standing SFU node's first deploy, such as sfu-fra1, may only create its Droplet and firewall.
const types = new Map([
  ["Node", SfuDroplet.Type],
  ["Firewall", DigitalOcean.Firewall.Type],
]);
export const sfuBootstrapMatches = (rows: ReadonlyArray<BootstrapRow>) => createsExactly(types, rows);

if (import.meta.main) {
  await runCreateOnlyBootstrap({ directory: "sfu", approval: "CHALK_SFU_PRODUCTION_BOOTSTRAP", label: "SFU", resources: "one SFU Droplet and its firewall", types });
}
