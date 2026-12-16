import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { firewallConfig, parseConfig, renderCloudInit, signingHelper, trustAnchorBundle } from "./config.ts";

const input = { environment: "production", role_arn: "arn:aws:iam::123456789012:role/chalk-production-meeting-node-20260722", trust_anchor_certificate_file: "/dev/null" };

test("the meeting host defaults to the size that matches the t4g.small in sgp1, with SSH closed", () => {
  const config = parseConfig(input);
  assert.equal(config.size, "s-2vcpu-2gb");
  assert.equal(config.region, "sgp1");
  assert.deepEqual(config.ssh_addresses, []);
});

test("inputs that would shrink the host, open SSH to the internet or name another principal are refused", () => {
  assert.throws(() => parseConfig({ ...input, size: "s-1vcpu-2gb" }), /Invalid meeting-host input/);
  assert.throws(() => parseConfig({ ...input, environment: "staging" }), /Invalid meeting-host input/);
  assert.throws(() => parseConfig({ ...input, extra: true }), /Invalid meeting-host input/);
  assert.throws(() => parseConfig({ ...input, ssh_addresses: ["0.0.0.0/0"] }), /closed to the internet/);
  assert.throws(() => parseConfig({ ...input, ssh_addresses: ["203.0.113.9"] }), /CIDRs/);
  assert.throws(() => parseConfig({ ...input, role_arn: "arn:aws:iam::123456789012:user/hasan" }), /IAM role ARN/);
});

test("the firewall opens only the recording ports, plus SSH from listed operators", () => {
  const closed = firewallConfig(parseConfig(input), "chalk-meeting-production", 7);
  assert.deepEqual(
    (closed.inboundRules ?? []).map((rule) => `${rule.protocol}:${rule.ports}`),
    ["tcp:8443-8444", "icmp:0"],
  );
  const open = firewallConfig(parseConfig({ ...input, ssh_addresses: ["203.0.113.9/32"] }), "chalk-meeting-production", 7);
  assert.deepEqual(open.inboundRules?.[1], { protocol: "tcp", ports: "22", addresses: ["203.0.113.9/32"] });
});

test("cloud-init embeds the credential refresher verbatim, pins the signing helper and carries no placeholder", async () => {
  const rendered = await renderCloudInit({ ssh_addresses: ["203.0.113.9/32"] });
  assert.doesNotMatch(rendered, /\$\{(credentials_|signing_helper_|recording_ports|ssh_rules)/);
  assert.match(rendered, new RegExp(`releases/${signingHelper.version.replaceAll(".", "\\.")}/X86_64/`));
  assert.match(rendered, new RegExp(`echo "${signingHelper.sha256}  `));
  assert.match(rendered, /ufw allow 8443:8444\/tcp\n {2}- ufw allow proto tcp from 203\.0\.113\.9\/32 to any port 22\n {2}- ufw --force enable/);
  // The host is provisioned without a reboot, so enabling the refresh timer is not enough: it must also start.
  assert.match(rendered, /systemctl enable --now chalk-aws-credentials\.timer\n/);
  assert.match(rendered, /OnCalendar=\*:0\/15\n/);
  const script = readFileSync(new URL("chalk-aws-credentials", import.meta.url), "utf8");
  const embedded = rendered.split('  - path: /usr/local/sbin/chalk-aws-credentials\n    permissions: "0755"\n    content: |\n')[1]?.split("\n  - path: ")[0];
  assert.equal(
    embedded
      ?.split("\n")
      .map((line) => line.slice(6))
      .join("\n"),
    script.trimEnd(),
  );
  const closed = await renderCloudInit({ ssh_addresses: [] });
  assert.match(closed, /ufw allow 8443:8444\/tcp\n {2}- ufw --force enable/);
  assert.doesNotMatch(closed, /port 22/);
});

test("the trust anchor must be an unexpired public CA certificate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chalk-meeting-anchor-"));
  const make = (name: string, extra: string[]) => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(directory, `${name}.key`), "-out", join(directory, `${name}.crt`), "-days", "30", "-subj", `/CN=${name}`, ...extra], { stdio: "ignore", timeout: 60_000 });
    return join(directory, `${name}.crt`);
  };
  const ca = make("ca", ["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  const leaf = make("leaf", ["-addext", "basicConstraints=critical,CA:FALSE"]);
  assert.match(await trustAnchorBundle({ trust_anchor_certificate_file: ca }), /^-----BEGIN CERTIFICATE-----/);
  await assert.rejects(trustAnchorBundle({ trust_anchor_certificate_file: leaf }), /must be a CA certificate/);
  await assert.rejects(trustAnchorBundle({ trust_anchor_certificate_file: ca }, new Date(Date.now() + 31 * 86_400_000)), /has expired/);
  const withKey = join(directory, "with-key.pem");
  writeFileSync(withKey, readFileSync(ca, "utf8") + readFileSync(join(directory, "ca.key"), "utf8"));
  await assert.rejects(trustAnchorBundle({ trust_anchor_certificate_file: withKey }), /only the public CA certificate/);
  await assert.rejects(trustAnchorBundle({ trust_anchor_certificate_file: join(directory, "absent.pem") }), /unreadable/);
});
