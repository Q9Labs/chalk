import * as AWS from "@alchemy.run/aws";
import * as DigitalOcean from "@alchemy.run/digitalocean";
import type { BootstrapRow } from "./deploy.ts";
import { SfuDroplet } from "../providers/digitalocean-sfu-droplet.ts";
import { createsExactly, runCreateOnlyBootstrap } from "./create-only-bootstrap.ts";

// The meeting host's first deploy may only create its Droplet, firewall, reserved address and Roles Anywhere identity.
const types = new Map([
  ["Node", SfuDroplet.Type],
  ["Firewall", DigitalOcean.Firewall.Type],
  ["Address", DigitalOcean.ReservedIp.Type],
  ["AddressAssignment", DigitalOcean.ReservedIpAssignment.Type],
  ["TrustAnchor", AWS.RolesAnywhere.TrustAnchor.Type],
  ["Profile", AWS.RolesAnywhere.Profile.Type],
]);
export const meetingHostBootstrapMatches = (rows: ReadonlyArray<BootstrapRow>) => createsExactly(types, rows);

if (import.meta.main) {
  await runCreateOnlyBootstrap({
    directory: "meeting-host",
    approval: "CHALK_MEETING_HOST_PRODUCTION_BOOTSTRAP",
    label: "meeting host",
    resources: "its Droplet, firewall, reserved address and Roles Anywhere identity",
    types,
  });
}
