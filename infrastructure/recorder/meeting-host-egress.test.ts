import assert from "node:assert/strict";
import { test } from "node:test";
import type * as DigitalOcean from "@alchemy.run/digitalocean";
import * as Output from "alchemy/Output";
import { encodeState, inMemoryState, reviveStateRecursive } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { stackOutput } from "../meeting-host/config.ts";
import { controlDestinations, poolFirewallProps, productionPoolFirewallProps, recorderControlPorts } from "./resources.ts";

const aws = "13.251.144.60/32";
const reserved = "192.0.2.7";

// The meeting-host output as the state store returns it: encoded to JSON on write and revived on read.
const persisted = (reservedIp: string) => {
  const output = stackOutput({ name: "chalk-meeting-production", ipv4: "192.0.2.9", dropletId: 1 }, reservedIp, "arn:anchor", "arn:profile");
  return reviveStateRecursive(JSON.parse(JSON.stringify(encodeState(output))));
};

// Resolves the firewall's outbound rules the way a plan does, against a state store holding `outputs`.
const outboundRules = (control: string[], outputs: Record<string, Record<string, unknown>>, role: "capture" | "render" = "capture") => {
  const resolve = Effect.gen(function* () {
    const config = { environment: "production" as const, control_addresses: control };
    const meetingHost = yield* Output.stackRef<{ reserved_ip: Redacted.Redacted<string> }>("meeting-host", { stage: "production" });
    return yield* Output.evaluate(productionPoolFirewallProps(config, role, meetingHost).outboundRules, {});
  }).pipe(Effect.provide(inMemoryState({}, outputs)));
  return Effect.runPromise(resolve as Effect.Effect<DigitalOcean.FirewallRule[], unknown>);
};

const controlRule = (rules: readonly { ports?: string; addresses?: readonly string[] }[]) => rules.filter((rule) => rule.ports === recorderControlPorts);

test("production recorder workers may reach the meeting host's reserved address on the control ports", async () => {
  const outputs = { "meeting-host": { production: persisted(reserved) } };
  for (const role of ["capture", "render"] as const) {
    const rules = await outboundRules([aws], outputs, role);
    assert.deepEqual(controlRule(rules), [{ protocol: "tcp", ports: recorderControlPorts, addresses: [aws, `${reserved}/32`] }]);
    // Every other rule is exactly what the configured addresses alone give.
    const plain = poolFirewallProps({ environment: "production", control_addresses: [aws] }, role).outboundRules ?? [];
    assert.deepEqual(
      rules.filter((rule) => rule.ports !== recorderControlPorts),
      plain.filter((rule) => rule.ports !== recorderControlPorts),
    );
  }
});

test("a reserved address the inputs already list is not added twice", async () => {
  const rules = await outboundRules([aws, `${reserved}/32`], { "meeting-host": { production: persisted(reserved) } });
  assert.deepEqual(controlRule(rules)[0]?.addresses, [aws, `${reserved}/32`]);
  assert.deepEqual(controlDestinations([aws], undefined), [aws]);
});

test("a production recorder plan fails when the meeting-host stack has no output", async () => {
  await assert.rejects(outboundRules([aws], {}), /meeting-host/);
});

test("the reserved address survives the state store's redaction encoding", () => {
  const revived = persisted(reserved) as { reserved_ip: unknown };
  assert.ok(Redacted.isRedacted(revived.reserved_ip));
});
