import { describe, expect, it } from "vitest";
import vectors from "../../../../../contract/webhooks/v1/signature-vectors.json";
import fixtures from "../../../../../contract/webhooks/v1/fixtures.json";
import schema from "../../../../../contract/webhooks/v1/event.schema.json";
import { signTestOnlyWebhook } from "./test";
import type { KnownWebhookEventV1 } from "./generated/event-v1";
import { verifyWebhook } from "./verify";

type JsonSchema = {
  readonly $ref?: string;
  readonly enum?: readonly unknown[];
  readonly items?: JsonSchema;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly allOf?: readonly JsonSchema[];
};
type EnumLeaf = { readonly path: readonly (string | number)[]; readonly value: unknown; readonly allowed: readonly unknown[] };

const definitions = schema.$defs as Readonly<Record<string, JsonSchema>>;
const resolve = (node: JsonSchema): JsonSchema => (node.$ref ? resolve(definitions[node.$ref.slice("#/$defs/".length)]!) : node);
const eventSchema = (event: string): JsonSchema => resolve(schema.oneOf.map((branch) => resolve(branch as JsonSchema)).find((branch) => (branch.properties?.event as { const?: string } | undefined)?.const === event)!);

const enumLeaves = (value: unknown, node: JsonSchema, path: readonly (string | number)[] = []): EnumLeaf[] => {
  const resolved = resolve(node);
  if (resolved.enum) return [{ path, value, allowed: resolved.enum }];
  const fromAllOf = (resolved.allOf ?? []).flatMap((part) => enumLeaves(value, part, path));
  if (Array.isArray(value) && resolved.items) return [...fromAllOf, ...value.flatMap((entry, index) => enumLeaves(entry, resolved.items!, [...path, index]))];
  if (value === null || typeof value !== "object" || !resolved.properties) return fromAllOf;
  const object = value as Record<string, unknown>;
  return [...fromAllOf, ...Object.entries(resolved.properties).flatMap(([key, child]) => (key in object || resolve(child).enum ? enumLeaves(object[key], child, [...path, key]) : []))];
};

const withValue = (body: unknown, path: readonly (string | number)[], value: unknown): unknown => {
  const copy = structuredClone(body) as Record<string | number, unknown>;
  const parent = path.slice(0, -1).reduce<Record<string | number, unknown>>((node, key) => node[key] as Record<string | number, unknown>, copy);
  parent[path.at(-1)!] = value;
  return copy;
};

const cases = fixtures.fixtures.flatMap((fixture) => {
  const body = JSON.parse(fixture.body_utf8) as { id: string };
  return enumLeaves(body, eventSchema(fixture.event)).map((leaf) => ({ event: fixture.event, body, leaf }));
});

const verify = async (body: unknown, id: string) => {
  const secret = vectors.secrets[0]!.value;
  const rawBody = new TextEncoder().encode(JSON.stringify(body));
  const timestamp = Number(vectors.webhook_timestamp);
  const headers = await signTestOnlyWebhook({ rawBody, webhookId: id, timestamp, secrets: [secret] });
  return verifyWebhook({ rawBody, headers, secrets: [secret], now: () => new Date(timestamp * 1_000) });
};

describe("webhook enums", () => {
  it("exercises every enum the contract declares", () => {
    const declared = (node: unknown): string[] => {
      if (node === null || typeof node !== "object") return [];
      const own = Array.isArray((node as JsonSchema).enum) ? [JSON.stringify((node as JsonSchema).enum)] : [];
      return [...own, ...Object.values(node).flatMap(declared)];
    };
    const exercised = new Set(cases.map(({ leaf }) => JSON.stringify(leaf.allowed)));
    expect(declared(schema).filter((list) => !exercised.has(list))).toEqual([]);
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
