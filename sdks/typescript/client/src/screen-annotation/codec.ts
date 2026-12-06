import { screenAnnotationDefinitions, screenAnnotationV1, type components } from "../generated/screen-annotation-v1";
import type { AnnotationLayerState } from "./index";

type Wire = components["schemas"];
type Definition = {
  readonly $ref?: string;
  readonly oneOf?: readonly Definition[];
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly type?: string;
  readonly properties?: Readonly<Record<string, Definition>>;
  readonly required?: readonly string[];
  readonly items?: Definition;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly format?: string;
  readonly pattern?: string;
};

const definitions: Readonly<Record<string, Definition>> = screenAnnotationDefinitions;
const bytes = new TextEncoder();
const correlation = new Set(["journey_id", "traceparent", "tracestate"]);
const frameDefinitions = new Map<string, Definition>([
  ["annotation_state", screenAnnotationDefinitions.ServerState],
  ["annotation_changed", screenAnnotationDefinitions.ServerChange],
  ["annotation_closed", screenAnnotationDefinitions.ServerClosed],
  ["annotation_receipt", screenAnnotationDefinitions.ServerReceipt],
  ["annotation_presence", screenAnnotationDefinitions.ServerPresence],
]);
const documentFrameDefinitions = new Map<string, Definition>([
  ["document_annotation_state", screenAnnotationDefinitions.DocumentServerState],
  ["document_annotation_changed", screenAnnotationDefinitions.DocumentServerChange],
  ["document_annotation_receipt", screenAnnotationDefinitions.DocumentServerReceipt],
  ["document_annotation_presence", screenAnnotationDefinitions.DocumentServerPresence],
]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const patterns = new Map<string, RegExp>([[screenAnnotationDefinitions.Color.pattern, new RegExp(screenAnnotationDefinitions.Color.pattern)]]);

export function annotationServerFrame(value: unknown, wireBytes: number): Wire["ServerFrame"] | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  const schema = frameDefinitions.get(value.type);
  if (!schema) return null;
  const frame = Object.fromEntries(Object.entries(value).filter(([key]) => !correlation.has(key)));
  const limit = value.type === "annotation_state" ? screenAnnotationV1.limits.stateBytes : screenAnnotationV1.limits.commandBytes;
  if (wireBytes > limit || !matches(frame, schema)) throw new Error("invalid screen annotation frame");
  // The structural schema and this type are generated from the same definitions.
  return frame as Wire["ServerFrame"];
}

export function documentAnnotationServerFrame(value: unknown, wireBytes: number): Wire["DocumentServerFrame"] | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  const schema = documentFrameDefinitions.get(value.type);
  if (!schema) return null;
  const frame = Object.fromEntries(Object.entries(value).filter(([key]) => !correlation.has(key)));
  const limit = value.type === "document_annotation_state" ? screenAnnotationV1.limits.stateBytes : screenAnnotationV1.limits.commandBytes;
  if (wireBytes > limit || !matches(frame, schema)) throw new Error("invalid document annotation frame");
  // The structural schema and this type are generated from the same definitions.
  return frame as Wire["DocumentServerFrame"];
}

export function encodeDocumentAnnotationFrame(frame: Wire["DocumentClientFrame"]): string | null {
  const wire = JSON.stringify(frame);
  const limit = frame.type === "document_annotation_presence" ? screenAnnotationV1.limits.presenceBytes : screenAnnotationV1.limits.commandBytes;
  return bytes.encode(wire).byteLength <= limit && matches(frame, screenAnnotationDefinitions.DocumentClientFrame) ? wire : null;
}

export function encodeAnnotationFrame(frame: Wire["ClientFrame"]): string | null {
  const wire = JSON.stringify(frame);
  const limit = frame.type === "annotation_presence" ? screenAnnotationV1.limits.presenceBytes : screenAnnotationV1.limits.commandBytes;
  return bytes.encode(wire).byteLength <= limit && matches(frame, screenAnnotationDefinitions.ClientFrame) ? wire : null;
}

function matches(value: unknown, schema: Definition): boolean {
  if (schema.$ref) {
    const referenced = definitions[schema.$ref.slice("#/$defs/".length)];
    return referenced !== undefined && matches(value, referenced);
  }
  if (schema.oneOf) return schema.oneOf.some((choice) => matches(value, choice));
  if ("const" in schema) return Object.is(value, schema.const);
  if (schema.enum) return schema.enum.includes(value);
  const match = schema.type && primitiveMatchers.get(schema.type);
  return match ? match(value, schema) : false;
}

const primitiveMatchers = new Map<string, (value: unknown, schema: Definition) => boolean>([
  ["null", (value) => value === null],
  ["boolean", (value) => typeof value === "boolean"],
  ["object", matchesObject],
  ["array", matchesArray],
  ["integer", matchesInteger],
  ["string", matchesString],
]);

function matchesObject(value: unknown, schema: Definition): boolean {
  return (
    isRecord(value) &&
    schema.required?.every((key) => Object.hasOwn(value, key)) === true &&
    Object.entries(value).every(([key, field]) => {
      const property = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      return property !== undefined && matches(field, property);
    })
  );
}

function matchesArray(value: unknown, schema: Definition): boolean {
  return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? 0) && value.every((item: unknown) => !!schema.items && matches(item, schema.items));
}

function matchesInteger(value: unknown, schema: Definition): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= (schema.minimum ?? 0) && value <= (schema.maximum ?? Number.MAX_SAFE_INTEGER);
}

function matchesString(value: unknown, schema: Definition): boolean {
  if (typeof value !== "string") return false;
  if (schema.format === "uuid") return uuid.test(value);
  const length = bytes.encode(value).byteLength;
  return length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? 0) && (!schema.pattern || patterns.get(schema.pattern)?.test(value) === true);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The server frames a replica applies. A Document replica translates its frames into these. */
export type AnnotationReplicaFrame<State extends AnnotationLayerState> = { readonly type: "annotation_state"; readonly server_at_ms: number; readonly enabled?: false; readonly state: State | null } | Wire["ServerChange"] | Wire["ServerClosed"] | Wire["ServerReceipt"] | Wire["ServerPresence"];
/** How a replica writes its frames on the wire. */
export type AnnotationReplicaWire = {
  readonly encode: (frame: Wire["ClientFrame"]) => string | null;
  readonly stateRequest: () => string | null;
};
export const screenWire: AnnotationReplicaWire = { encode: encodeAnnotationFrame, stateRequest: () => JSON.stringify({ type: "annotation_state_request" }) };

export function uuidV7(timeMs: number): string {
  const nonce = crypto.randomUUID();
  const timestamp = timeMs.toString(16).padStart(12, "0");
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${nonce.slice(15)}`;
}
