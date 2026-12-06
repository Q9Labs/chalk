// @ts-check

/**
 * The agents extension's TypeScript codec: wire types and a validator, both read from the contract's `agents` section.
 * It imports nothing, so the SDK can load it in its own chunk the first time a call meets an Agent. Sync enforces every
 * length and count limit; the codec checks shapes, ids and closed enums so a frame that decodes is well formed.
 */

/**
 * @typedef {{ readonly kind?: string, readonly nullable?: boolean, readonly optional?: boolean, readonly enum?: readonly string[], readonly of?: FieldSpec, readonly minimum?: number, readonly maximum?: number, readonly exactFields?: readonly string[], readonly requiredFields?: readonly string[], readonly fields?: { readonly [name: string]: FieldSpec } }} FieldObject
 * @typedef {string | readonly string[] | FieldObject} FieldSpec
 * @typedef {{ readonly exactFields: readonly string[], readonly requiredFields?: readonly string[], readonly fields: { readonly [name: string]: FieldSpec } }} ObjectSpec
 * @typedef {{ readonly type: string, readonly exactFields?: readonly string[], readonly acceptedFields?: readonly string[], readonly rejectedFields?: readonly string[] }} FrameSpec
 * @typedef {{
 *   readonly id: { readonly pattern: string },
 *   readonly errorCodes: readonly string[],
 *   readonly clientFrames: { readonly [name: string]: FrameSpec },
 *   readonly serverFrames: { readonly [name: string]: FrameSpec },
 *   readonly card: ObjectSpec & { readonly agentFields: readonly string[], readonly optionalFields: readonly string[], readonly action: ObjectSpec, readonly blocks: { readonly [type: string]: ObjectSpec | string } },
 *   readonly response: ObjectSpec,
 *   readonly privateMessage: ObjectSpec,
 * }} AgentsContract
 * @typedef {{ readonly k: "id" | "uuid" | "string" | "boolean" | "values" | "block" }
 *   | { readonly k: "integer", readonly min: number, readonly max?: number }
 *   | { readonly k: "enum", readonly values: readonly string[] }
 *   | { readonly k: "nullable" | "array", readonly of: Shape }
 *   | { readonly k: "ref", readonly ref: string }
 *   | { readonly k: "object", readonly fields: { readonly [name: string]: Shape }, readonly required: readonly string[] }} Shape
 */

/** @type {ReadonlyMap<string, Shape>} */
const named = new Map(Object.entries({ id: { k: "id" }, participant_id: { k: "uuid" }, uuid: { k: "uuid" }, iso8601Utc: { k: "string" }, chat_text: { k: "string" }, agent_card_block: { k: "block" }, agent_card_action: { k: "ref", ref: "action" } }));

/** @param {FieldSpec} spec @returns {Shape} */
function shapeOf(spec) {
  if (typeof spec === "string") return named.get(spec) ?? fail(spec);
  if (Array.isArray(spec)) return { k: "enum", values: spec };
  const field = /** @type {FieldObject} */ (spec);
  if (field.exactFields && field.fields) return objectShape({ exactFields: field.exactFields, requiredFields: field.requiredFields, fields: field.fields });
  if (field.enum) return { k: "enum", values: field.enum };
  const shape = scalarShape(field);
  return field.nullable ? { k: "nullable", of: shape } : shape;
}

/** @param {FieldObject} field @returns {Shape} */
function scalarShape(field) {
  switch (field.kind) {
    case "string":
    case "boolean":
      return { k: field.kind };
    case "integer":
      return field.maximum === undefined ? { k: "integer", min: field.minimum ?? 1 } : { k: "integer", min: field.minimum ?? 1, max: field.maximum };
    case "array":
      return { k: "array", of: shapeOf(field.of ?? fail("array items")) };
    case "object":
      return { k: "values" };
    default:
      throw new Error(`agents contract: unknown field kind ${field.kind}`);
  }
}

/**
 * @param {{ readonly exactFields: readonly string[], readonly requiredFields?: readonly string[], readonly optionalFields?: readonly string[], readonly fields: { readonly [name: string]: FieldSpec } }} spec
 * @param {readonly string[]} [keys]
 * @returns {Shape}
 */
function objectShape(spec, keys = spec.exactFields) {
  const optional = new Set(spec.optionalFields ?? []);
  const fields = Object.fromEntries(keys.map((name) => [name, name === "type" ? { k: "string" } : shapeOf(spec.fields[name] ?? fail(name))]));
  const required = keys.filter((name) => !optional.has(name) && (spec.requiredFields ?? keys).includes(name) && !isOptional(spec.fields[name]));
  return { k: "object", fields, required };
}

/** @param {string} name @returns {never} */
function fail(name) {
  throw new Error(`agents contract: no spec for ${name}`);
}

/** @param {FieldSpec | undefined} spec */
function isOptional(spec) {
  return typeof spec === "object" && !Array.isArray(spec) && spec.optional === true;
}

/** @param {readonly string[]} keys @param {{ readonly [name: string]: Shape }} fields @returns {Shape} */
function frameShape(keys, fields) {
  return { k: "object", fields: Object.fromEntries(keys.map((name) => [name, fields[name] ?? fail(name)])), required: keys };
}

/** @param {AgentsContract} agents */
function shapes(agents) {
  const card = agents.card;
  const blocks = Object.fromEntries(
    Object.entries(card.blocks)
      .filter(([, spec]) => typeof spec === "object")
      .map(([type, spec]) => {
        const object = /** @type {ObjectSpec} */ (spec);
        const shape = objectShape(object);
        if (shape.k !== "object") throw new Error("unreachable");
        return [type, { ...shape, fields: { ...shape.fields, type: { k: "enum", values: [type] } } }];
      }),
  );
  /** @type {{ readonly [name: string]: Shape }} */
  const refs = {
    action: objectShape(card.action),
    cardInput: objectShape(card, [...card.agentFields, ...card.optionalFields]),
    card: objectShape(card, [...card.exactFields, ...card.optionalFields]),
    response: objectShape(agents.response),
    privateMessage: objectShape(agents.privateMessage),
  };
  /** @type {{ readonly [name: string]: Shape }} */
  const frameFields = {
    request_id: { k: "string" },
    card: { k: "ref", ref: "card" },
    cards: { k: "array", of: { k: "ref", ref: "card" } },
    responses: { k: "array", of: { k: "ref", ref: "response" } },
    private_messages: { k: "array", of: { k: "ref", ref: "privateMessage" } },
    response: { k: "ref", ref: "response" },
    message: { k: "ref", ref: "privateMessage" },
    card_id: { k: "id" },
    revision: { k: "integer", min: 1 },
    action_id: { k: "id" },
    values: { k: "values" },
    client_message_id: { k: "uuid" },
    to_participant_id: { k: "uuid" },
    text: { k: "string" },
    error_code: { k: "enum", values: agents.errorCodes },
  };
  /** @param {FrameSpec} frame @param {{ readonly [name: string]: Shape }} fields */
  const variants = (frame, fields) => {
    const typed = { ...fields, type: { k: "enum", values: [frame.type] } };
    if (frame.exactFields) return [frameShape(frame.exactFields, typed)];
    const accepted = frameShape(frame.acceptedFields ?? [], { ...typed, outcome: { k: "enum", values: ["accepted"] } });
    const rejected = frameShape(frame.rejectedFields ?? [], { ...typed, outcome: { k: "enum", values: ["rejected"] }, card_id: { k: "nullable", of: { k: "id" } }, revision: { k: "nullable", of: { k: "integer", min: 1 } } });
    return [accepted, rejected];
  };
  const client = Object.fromEntries(Object.values(agents.clientFrames).map((frame) => [frame.type, variants(frame, { ...frameFields, card: { k: "ref", ref: "cardInput" } })]));
  const server = Object.fromEntries(Object.values(agents.serverFrames).map((frame) => [frame.type, variants(frame, frameFields)]));
  return { blocks, refs, client, server };
}

/** @param {Shape} shape @param {{ readonly [ref: string]: string }} names @returns {string} */
function tsType(shape, names) {
  switch (shape.k) {
    case "id":
    case "uuid":
    case "string":
      return "string";
    case "boolean":
      return "boolean";
    case "integer":
      return "number";
    case "values":
      return "{ readonly [id: string]: string | readonly string[] | number }";
    case "block":
      return "WireAgentCardBlock";
    case "enum":
      return shape.values.map((value) => JSON.stringify(value)).join(" | ");
    case "nullable":
      return `${tsType(shape.of, names)} | null`;
    case "array":
      return `readonly (${tsType(shape.of, names)})[]`;
    case "ref":
      return names[shape.ref] ?? fail(shape.ref);
    case "object":
      return `{ ${Object.entries(shape.fields)
        .map(([name, field]) => `readonly ${name}${shape.required.includes(name) ? "" : "?"}: ${tsType(field, names)}`)
        .join("; ")} }`;
  }
}

/**
 * @param {AgentsContract} agents
 * @param {readonly string[]} correlationKeys
 * @param {number} maxClientFrameBytes
 */
export function renderAgentsTypeScript(agents, correlationKeys, maxClientFrameBytes) {
  const { blocks, refs, client, server } = shapes(agents);
  const names = { action: "WireAgentCardAction", cardInput: "WireAgentCardInput", card: "WireAgentCard", response: "WireAgentCardResponse", privateMessage: "WireAgentPrivateMessage" };
  /** @param {{ readonly [type: string]: readonly Shape[] }} frames */
  const union = (frames) =>
    Object.values(frames)
      .flat()
      .map((shape) => tsType(shape, names))
      .join(" | ");
  const lines = [
    "// Generated by tools/contract-fixture-proof/src/emitters/sync-typescript.mjs",
    "// Do not edit by hand.",
    "",
    `export type AgentErrorCode = ${agents.errorCodes.map((code) => JSON.stringify(code)).join(" | ")};`,
    `export type WireAgentCardBlock = ${Object.values(blocks)
      .map((shape) => tsType(shape, names))
      .join(" | ")};`,
    ...Object.entries(names).map(([ref, name]) => `export type ${name} = ${tsType(refs[ref] ?? fail(ref), names)};`),
    `export type AgentsClientFrame = ${union(client)};`,
    `export type AgentsServerFrame = ${union(server)};`,
    "",
    'type Scalar = "id" | "uuid" | "string" | "boolean" | "values" | "block";',
    "type Shape =",
    "  | { readonly k: Scalar }",
    '  | { readonly k: "integer"; readonly min: number; readonly max?: number }',
    '  | { readonly k: "enum"; readonly values: readonly string[] }',
    '  | { readonly k: "nullable" | "array"; readonly of: Shape }',
    '  | { readonly k: "ref"; readonly ref: string }',
    '  | { readonly k: "object"; readonly fields: { readonly [name: string]: Shape }; readonly required: readonly string[] };',
    "type Shapes = { readonly [name: string]: Shape };",
    "type Frames = { readonly [type: string]: readonly Shape[] };",
    "",
    `const ID = new RegExp(${JSON.stringify(agents.id.pattern)}, "u");`,
    "const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;",
    `const CORRELATION_KEYS: readonly string[] = ${JSON.stringify(correlationKeys)};`,
    `const BLOCKS: Shapes = ${JSON.stringify(blocks)};`,
    `const REFS: Shapes = ${JSON.stringify(refs)};`,
    `const CLIENT_FRAMES: Frames = ${JSON.stringify(client)};`,
    `const SERVER_FRAMES: Frames = ${JSON.stringify(server)};`,
    "",
    "function isRecord(value: unknown): value is { readonly [key: string]: unknown } {",
    "  return typeof value === 'object' && value !== null && !Array.isArray(value);",
    "}",
    "const SCALARS: { readonly [K in Scalar]: (value: unknown) => boolean } = {",
    "  id: (value) => typeof value === 'string' && ID.test(value),",
    "  uuid: (value) => typeof value === 'string' && UUID.test(value),",
    "  string: (value) => typeof value === 'string',",
    "  boolean: (value) => typeof value === 'boolean',",
    "  values: (value) => isRecord(value) && Object.entries(value).every(([key, item]) => ID.test(key) && (typeof item === 'string' || typeof item === 'number' || (Array.isArray(item) && item.every((entry) => typeof entry === 'string')))),",
    "  block: (value) => isRecord(value) && typeof value.type === 'string' && Object.hasOwn(BLOCKS, value.type),",
    "};",
    "function firstMismatch<T>(items: readonly T[], check: (item: T, index: number) => string | null): string | null {",
    "  for (const [index, item] of items.entries()) {",
    "    const found = check(item, index);",
    "    if (found !== null) return found;",
    "  }",
    "  return null;",
    "}",
    "function objectMismatch(value: unknown, shape: Extract<Shape, { readonly k: 'object' }>, path: string, extra: readonly string[]): string | null {",
    "  if (!isRecord(value)) return path;",
    "  const unknownKey = Object.keys(value).find((key) => !Object.hasOwn(shape.fields, key) && !extra.includes(key));",
    "  if (unknownKey !== undefined) return `${path}.${unknownKey}`;",
    "  const missing = shape.required.find((key) => !Object.hasOwn(value, key));",
    "  if (missing !== undefined) return `${path}.${missing}`;",
    "  return firstMismatch(Object.entries(shape.fields), ([key, field]) => (Object.hasOwn(value, key) ? mismatch(value[key], field, `${path}.${key}`) : null));",
    "}",
    "function nested(value: unknown, shape: Shape | undefined, path: string): string | null {",
    "  return shape ? mismatch(value, shape, path) : path;",
    "}",
    "function mismatch(value: unknown, shape: Shape, path: string): string | null {",
    "  switch (shape.k) {",
    "    case 'integer':",
    "      return typeof value === 'number' && Number.isInteger(value) && value >= shape.min && value <= (shape.max ?? Number.MAX_SAFE_INTEGER) ? null : path;",
    "    case 'enum':",
    "      return typeof value === 'string' && shape.values.includes(value) ? null : path;",
    "    case 'nullable':",
    "      return value === null ? null : mismatch(value, shape.of, path);",
    "    case 'array':",
    "      return Array.isArray(value) ? firstMismatch(value, (item, index) => mismatch(item, shape.of, `${path}[${index}]`)) : path;",
    "    case 'ref':",
    "      return nested(value, REFS[shape.ref], path);",
    "    case 'object':",
    "      return objectMismatch(value, shape, path, []);",
    "    default:",
    "      if (!SCALARS[shape.k](value)) return path;",
    "      return shape.k === 'block' && isRecord(value) && typeof value.type === 'string' ? nested(value, BLOCKS[value.type], path) : null;",
    "  }",
    "}",
    "function frameMismatch(value: unknown, frames: Frames, extra: readonly string[]): string | null {",
    "  const variants = isRecord(value) && typeof value.type === 'string' ? frames[value.type] : undefined;",
    "  if (!variants) return 'type';",
    "  const found = variants.map((variant) => (variant.k === 'object' ? objectMismatch(value, variant, '', extra) : ''));",
    "  return found.includes(null) ? null : (found[0] ?? 'type');",
    "}",
    "function isServerFrame(value: unknown): value is AgentsServerFrame {",
    "  return frameMismatch(value, SERVER_FRAMES, CORRELATION_KEYS) === null;",
    "}",
    "function isClientFrame(value: unknown): value is AgentsClientFrame {",
    "  return frameMismatch(value, CLIENT_FRAMES, []) === null;",
    "}",
    "",
    "/** Reads an agents frame from Sync; the base codec has already checked its correlation fields. */",
    "export function decodeAgentsServerFrame(value: unknown): AgentsServerFrame {",
    "  if (isServerFrame(value)) return value;",
    "  throw new Error(`agents frame does not match the contract at ${frameMismatch(value, SERVER_FRAMES, CORRELATION_KEYS)}`);",
    "}",
    "",
    "/** Reads an agents frame a client sent, as Sync would. */",
    "export function decodeAgentsClientFrame(value: unknown): AgentsClientFrame {",
    "  if (isClientFrame(value)) return value;",
    "  throw new Error(`agents frame does not match the contract at ${frameMismatch(value, CLIENT_FRAMES, [])}`);",
    "}",
    "",
    "/** Checks an outgoing agents frame against the contract, so a malformed card fails here instead of at Sync. */",
    "export function encodeAgentsClientFrame(frame: AgentsClientFrame): string {",
    "  const found = frameMismatch(frame, CLIENT_FRAMES, []);",
    "  if (found !== null) throw new Error(`${frame.type} does not match the contract at ${found}`);",
    "  const wire = JSON.stringify(frame);",
    `  if (new TextEncoder().encode(wire).byteLength > ${maxClientFrameBytes}) throw new Error(\`\${frame.type} is larger than ${maxClientFrameBytes} bytes\`);`,
    "  return wire;",
    "}",
  ];
  return `${lines.join("\n")}\n`;
}
