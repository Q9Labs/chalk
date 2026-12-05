import { describe, expect, it } from "vitest";
import vectors from "../../../../../contract/webhooks/v1/signature-vectors.json";
import fixtures from "../../../../../contract/webhooks/v1/fixtures.json";
import schema from "../../../../../contract/webhooks/v1/event.schema.json";
import { signTestOnlyWebhook } from "./test";
import type { KnownWebhookEventV1 } from "./generated/event-v1";
import { verifyWebhook } from "./verify";

type JsonSchema = {
  readonly $ref?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly items?: JsonSchema;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly allOf?: readonly JsonSchema[];
};
type Path = readonly (string | number)[];
type EnumLeaf = { readonly path: Path; readonly value: unknown; readonly allowed: readonly unknown[] };

const definitions = schema.$defs as Readonly<Record<string, JsonSchema>>;
const resolve = (node: JsonSchema): JsonSchema => (node.$ref ? resolve(definitions[node.$ref.slice("#/$defs/".length)]!) : node);
const eventSchema = (event: string): JsonSchema => resolve(schema.oneOf.map((branch) => resolve(branch as JsonSchema)).find((branch) => branch.properties?.event?.const === event)!);

// A node plus every allOf part it composes, all resolved, so constraints on one property can be read together.
const parts = (node: JsonSchema): JsonSchema[] => {
  const resolved = resolve(node);
  return [resolved, ...(resolved.allOf ?? []).flatMap(parts)];
};

// Every value constrained only by a string enum. A property an Event pins with `const`
// (status "completed" on recording.completed) is not open: a new value means a new Event.
const enumLeaves = (value: unknown, nodes: readonly JsonSchema[], path: Path = []): EnumLeaf[] => {
  const all = nodes.flatMap(parts);
  if (all.some((node) => "const" in node)) return [];
  const allowed = all.find((node) => node.enum)?.enum;
  if (allowed) return [{ path, value, allowed }];
  const items = all.flatMap((node) => (node.items ? [node.items] : []));
  if (Array.isArray(value)) return value.flatMap((entry, index) => enumLeaves(entry, items, [...path, index]));
  if (value === null || typeof value !== "object") return [];
  const object = value as Record<string, unknown>;
  const keys = new Set(all.flatMap((node) => Object.keys(node.properties ?? {})));
  return [...keys].flatMap((key) => {
    const children = all.flatMap((node) => (node.properties?.[key] ? [node.properties[key]] : []));
    const optionalEnum = !(key in object) && children.flatMap(parts).some((node) => node.enum);
    return key in object || optionalEnum ? enumLeaves(object[key], children, [...path, key]) : [];
  });
};

const withValue = (body: unknown, path: Path, value: unknown): unknown => {
  const copy = structuredClone(body) as Record<string | number, unknown>;
  const parent = path.slice(0, -1).reduce<Record<string | number, unknown>>((node, key) => node[key] as Record<string | number, unknown>, copy);
  parent[path.at(-1)!] = value;
  return copy;
};

const cases = fixtures.fixtures.flatMap((fixture) => {
  const body = JSON.parse(fixture.body_utf8) as { id: string };
  return enumLeaves(body, [eventSchema(fixture.event)]).map((leaf) => ({ event: fixture.event, body, leaf }));
});

const verify = async (body: unknown, id: string) => {
  const secret = vectors.secrets[0]!.value;
  const rawBody = new TextEncoder().encode(JSON.stringify(body));
  const timestamp = Number(vectors.webhook_timestamp);
  const headers = await signTestOnlyWebhook({ rawBody, webhookId: id, timestamp, secrets: [secret] });
  return verifyWebhook({ rawBody, headers, secrets: [secret], now: () => new Date(timestamp * 1_000) });
};

describe("webhook enums", () => {
  it("probes every open enum in the contract", () => {
    expect([...new Set(cases.map(({ event, leaf }) => `${event} ${leaf.path.filter((key) => typeof key === "string").join(".")}`))]).toEqual([
      "space.updated data.changed_fields",
      "participant.left data.object.reason",
      "participant.focus_changed data.object.app_state",
      "focus.completed data.object.status",
    ]);
  });

  it.each(cases.filter(({ leaf }) => leaf.value !== undefined).map((entry) => [`${entry.event} ${entry.leaf.path.join(".")}`, entry] as const))("fixture %s uses a declared value", (_name, { leaf }) => {
    expect(leaf.allowed).toContain(leaf.value);
  });

  it.each(cases.map((entry) => [`${entry.event} ${entry.leaf.path.join(".")}`, entry] as const))("accepts a value added after this SDK version at %s", async (_name, { body, leaf }) => {
    await expect(verify(withValue(body, leaf.path, "value_added_later"), body.id)).resolves.toBeDefined();
  });
});

// Compile-time proof that the generated types admit a value added later while keeping the known ones.
type FocusChanged = Extract<KnownWebhookEventV1, { readonly event: "participant.focus_changed" }>;
const knownAppState: FocusChanged["data"]["object"]["app_state"] = "active";
const laterAppState: FocusChanged["data"]["object"]["app_state"] = "value_added_later";
void [knownAppState, laterAppState];
