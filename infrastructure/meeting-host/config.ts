import type * as DigitalOcean from "@alchemy.run/digitalocean";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { loadInputs } from "../platform/inputs.ts";
import { cidr } from "../sfu/config.ts";

// Every DigitalOcean move must match or beat the AWS capacity it replaces. The EC2 node is a t4g.small: 2 vCPUs, 2 GiB.
export const sizes = ["s-2vcpu-2gb", "s-2vcpu-4gb"] as const;
// Recording mTLS control and the peer-authenticated issuer, the only ports the EC2 node's security group opens.
export const recordingPorts = { from: 8443, to: 8444 } as const;
// The Roles Anywhere host certificate's subject CN; the meeting node role's trust policy accepts only this name.
export const hostCommonName = "chalk-production-meeting";
export const signingHelper = { version: "1.8.1", sha256: "89f8574965fe3c38b9803af981e95db74996d6cc1f31d53e1eb7ec33d06be70f" } as const;

const schema = Schema.Struct({
  environment: Schema.Literal("production"),
  size: Schema.optional(Schema.Literals(sizes)),
  region: Schema.optional(Schema.String),
  ssh_key_name: Schema.optional(Schema.String),
  ssh_addresses: Schema.optional(Schema.Array(Schema.String)),
  role_arn: Schema.String,
  trust_anchor_certificate_file: Schema.String,
});

const fail = (message: string): never => {
  throw new Error(`${message} Input contents are not printed.`);
};

export const parseConfig = (input: unknown) => {
  const value = (() => {
    try {
      return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(input);
    } catch {
      return fail("Invalid meeting-host input types or unknown fields.");
    }
  })();
  const sshAddresses = value.ssh_addresses ?? [];
  if (!sshAddresses.every(cidr)) fail("meeting-host ssh_addresses must be CIDRs.");
  if (sshAddresses.some((address) => address.endsWith("/0"))) fail("meeting-host SSH stays closed to the internet; list operator addresses only.");
  if (!/^arn:aws:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]+$/.test(value.role_arn)) fail("meeting-host role_arn must be an IAM role ARN.");
  return { ...value, size: value.size ?? "s-2vcpu-2gb", region: value.region ?? "sgp1", ssh_key_name: value.ssh_key_name ?? "chalk-sfu-operator", ssh_addresses: sshAddresses };
};
export type MeetingHostConfig = ReturnType<typeof parseConfig>;

export const loadConfig = () => loadInputs("meeting-host", parseConfig);

// The trust anchor is a CA certificate. Its key signs the host certificate once and is then discarded, so the CA
// can never issue another identity; rotation makes a new CA and replaces the bundle in place.
export const trustAnchorBundle = async (config: Pick<MeetingHostConfig, "trust_anchor_certificate_file">, now = new Date()): Promise<string> => {
  const pem = await readFile(config.trust_anchor_certificate_file, "utf8").catch(() => fail("meeting-host trust_anchor_certificate_file is unreadable."));
  const certificate = (() => {
    try {
      return new X509Certificate(pem);
    } catch {
      return fail("meeting-host trust_anchor_certificate_file is not a PEM certificate.");
    }
  })();
  if (!certificate.ca) fail("meeting-host trust anchor must be a CA certificate.");
  if (new Date(certificate.validTo) <= now) fail("meeting-host trust anchor has expired.");
  if (/PRIVATE KEY/.test(pem)) fail("meeting-host trust_anchor_certificate_file must hold only the public CA certificate.");
  return certificate.toString();
};

const indent = (text: string, spaces: number) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => (line ? `${" ".repeat(spaces)}${line}` : ""))
    .join("\n");

export const renderCloudInit = async (config: Pick<MeetingHostConfig, "ssh_addresses">): Promise<string> => {
  const read = (name: string) => readFile(new URL(name, import.meta.url), "utf8");
  const [template, script, service, timer] = await Promise.all([read("cloud-init.yaml.tpl"), read("chalk-aws-credentials"), read("chalk-aws-credentials.service"), read("chalk-aws-credentials.timer")]);
  const values: Record<string, string> = {
    credentials_script: indent(script, 6),
    credentials_service: indent(service, 6),
    credentials_timer: indent(timer, 6),
    signing_helper_version: signingHelper.version,
    signing_helper_sha256: signingHelper.sha256,
    recording_ports: `${recordingPorts.from}:${recordingPorts.to}`,
    ssh_rules: config.ssh_addresses.map((address) => `  - ufw allow proto tcp from ${address} to any port 22`).join("\n"),
  };
  const rendered = template.replace(/\$\{([a-z_0-9]+)\}/g, (match: string, name: string) => values[name] ?? match);
  const unresolved = rendered.match(/\$\{(credentials_[a-z]+|signing_helper_[a-z0-9]+|recording_ports|ssh_rules)\}/);
  if (unresolved) throw new Error(`Unrendered cloud-init placeholder ${unresolved[0]}`);
  return rendered.replace(/\n{2,}(\s+- ufw --force enable)/, "\n$1");
};

export const firewallConfig = (config: Pick<MeetingHostConfig, "ssh_addresses">, name: string, dropletId: number): DigitalOcean.FirewallProps => {
  const all = ["0.0.0.0/0", "::/0"];
  return {
    name,
    dropletIds: [dropletId],
    inboundRules: [{ protocol: "tcp", ports: `${recordingPorts.from}-${recordingPorts.to}`, addresses: all }, ...(config.ssh_addresses.length ? [{ protocol: "tcp" as const, ports: "22" as const, addresses: [...config.ssh_addresses] }] : []), { protocol: "icmp", ports: "0", addresses: all }],
    outboundRules: [
      { protocol: "udp", ports: "1-65535", addresses: all },
      { protocol: "tcp", ports: "1-65535", addresses: all },
      { protocol: "icmp", ports: "0", addresses: all },
    ],
  };
};

// public_ip is the droplet's own address, which outbound connections use: the SFU and recorder firewalls allow it.
// reserved_ip receives inbound recording traffic, so recording-control DNS names it and survives a host replacement.
export const stackOutput = (node: Pick<DigitalOcean.DropletAttributes, "name" | "ipv4" | "dropletId">, reservedIp: string, trustAnchorArn: string, profileArn: string) => ({
  name: node.name,
  droplet_id: String(node.dropletId),
  public_ip: Redacted.make(node.ipv4),
  reserved_ip: Redacted.make(reservedIp),
  trust_anchor_arn: trustAnchorArn,
  profile_arn: profileArn,
});
