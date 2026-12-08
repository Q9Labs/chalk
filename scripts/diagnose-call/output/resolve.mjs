// @ts-check
// fallow-ignore-file complexity -- the rules branch on every kind of evidence; diagnose-call.test.mjs covers each branch, which the CRAP estimate cannot see.
/**
 * Lookup: any handle, raw id, session alias, tenant or person name to the things it can mean. It never picks silently: a query that
 * matches more than one thing returns every candidate, and the caller shows them.
 *
 * A session id has three meanings in Chalk (an Episode id, an SDK client session `cs_`, a media provider's session id), so a raw id
 * is matched against all of them and each candidate says which meaning matched.
 */
import { formatHandle, parseHandle, resolveHandle } from "../../../sdks/typescript/client/src/obs/ids.ts";
import { ID_KINDS } from "../../../sdks/typescript/client/src/obs/registry.ts";
import { localWhen } from "./format.mjs";
import { refKind } from "./views.mjs";

/** @typedef {import("../proof/fixture-world.mjs").World} World */
/** @typedef {import("../proof/check.mjs").Item} Item */
/** @typedef {import("../proof/verdict.mjs").Verdict} Verdict */
/** @typedef {import("./views.mjs").Candidate} Candidate */

/**
 * What a candidate opens.
 * @typedef {{ kind: "item", item: Item }
 *   | { kind: "finding", item: Item, finding: string }
 *   | { kind: "person", person: { kind: "user" | "agent", id: string } | { kind: "seat", item: Item, participants: string[] }, tenant: string }
 *   | { kind: "tenant", tenant: string }} Target
 * `name` is what a name query matches: a tenant's, a person's or a guest seat's name. A guest has no User or Agent, so a guest is their
 * seats in one Episode that share a name and the Tenant's key (profile.mjs): a guest who rejoins gets a new seat each time, and every
 * one of them targets all of them. A name matches as whole words anywhere in it, so "Hussain" finds "Syed Hussain Shoaib".
 * @typedef {Candidate & { target: Target, tenant_id: string, name: string | null }} Entry
 */

/**
 * @param {World} world
 * @param {readonly Item[]} items
 * @param {readonly { item: Item, verdict: Verdict | null }[]} verdicts the stored verdict of each item, for finding handles
 * @returns {Entry[]}
 */
export function indexWorld(world, items, verdicts) {
  const tenantOf = (/** @type {string} */ id) => world.tenants.find((tenant) => tenant.id === id);
  const tenantName = (/** @type {string} */ id) => tenantOf(id)?.name ?? id;
  /** @type {Entry[]} */
  const entries = [];
  for (const tenant of world.tenants) entries.push({ kind: "tenant", id: tenant.id, label: tenant.name, tenant: null, meaning: null, when_ms: null, target: { kind: "tenant", tenant: tenant.id }, tenant_id: tenant.id, name: tenant.name });
  for (const person of world.people)
    entries.push({ kind: person.kind, id: person.id, label: person.name, tenant: tenantName(person.tenant), meaning: null, when_ms: null, target: { kind: "person", person: { kind: person.kind, id: person.id }, tenant: person.tenant }, tenant_id: person.tenant, name: person.name });
  // Labels name other records by handle, shortened against every id of that kind in the world, the way a view finalizes its handles.
  const episodes = items.filter((item) => item.declaration.kind === "episode").map((item) => item.id);
  const seats = items.flatMap((item) => (item.declaration.kind === "episode" ? item.declaration.seats.map((seat) => seat.participant) : []));
  for (const item of items) entries.push(...itemEntries(item, tenantName(item.tenant), tenantOf(item.tenant)?.tz ?? "UTC", episodes));
  for (const session of world.sessions) {
    const item = items.find((candidate) => candidate.id === session.episode);
    if (!item) continue;
    entries.push({
      kind: session.meaning === "client_session" ? "client_session" : "media_connection",
      id: session.id,
      label: `session of ${formatHandle("participant", session.participant, { scope: seats })}`,
      tenant: tenantName(item.tenant),
      meaning: session.meaning,
      when_ms: item.declaration.window.from_ms,
      target: { kind: "item", item },
      tenant_id: item.tenant,
      name: null,
    });
  }
  for (const { item, verdict } of verdicts) {
    for (const finding of verdict?.findings ?? []) entries.push({ kind: "finding", id: finding.id, label: finding.code, tenant: tenantName(item.tenant), meaning: null, when_ms: finding.window.from_ms, target: { kind: "finding", item, finding: finding.id }, tenant_id: item.tenant, name: null });
  }
  for (const item of items) {
    for (const o of world.evidence[item.id]?.observations ?? []) entries.push({ kind: "event", id: o.id, label: o.fact, tenant: tenantName(item.tenant), meaning: null, when_ms: o.window.from_ms, target: { kind: "item", item }, tenant_id: item.tenant, name: null });
  }
  return entries;
}

/**
 * The item itself and, for an Episode, each seat: a guest's seats are the only handle a guest has, so each targets the guest's seats.
 * @param {Item} item
 * @param {string} tenant the tenant's name
 * @param {string} tz
 * @param {readonly string[]} episodes every Episode id, the scope its handle is shortened against
 * @returns {Entry[]}
 */
function itemEntries(item, tenant, tz, episodes) {
  const declaration = item.declaration;
  const when_ms = declaration.window.from_ms;
  /** @type {Entry[]} */
  const entries = [{ kind: refKind(item.kind), id: item.id, label: localWhen(when_ms, tz, true), tenant, meaning: item.kind === "episode" ? "episode" : null, when_ms, target: { kind: "item", item }, tenant_id: item.tenant, name: null }];
  if (declaration.kind !== "episode") return entries;
  const guestSeats = (/** @type {typeof declaration.seats[number]} */ seat) => {
    const key = seat.person.kind === "guest" ? seat.person.key : null;
    if (!key) return [seat.participant];
    return declaration.seats.filter((other) => other.person.kind === "guest" && other.person.key === key && other.name === seat.name).map((other) => other.participant);
  };
  for (const seat of declaration.seats) {
    const person = seat.person;
    const guest = person.kind === "guest";
    /** @type {Target} */
    const target = { kind: "person", person: person.kind === "guest" ? { kind: "seat", item, participants: guestSeats(seat) } : { kind: person.kind, id: person.id }, tenant: item.tenant };
    entries.push({ kind: "participant", id: seat.participant, label: `${seat.name ?? "unnamed"} ${seat.role} in ${formatHandle("episode", item.id, { scope: episodes })}`, tenant, meaning: guest ? "guest" : null, when_ms, target, tenant_id: item.tenant, name: guest ? seat.name : null });
  }
  return entries;
}

const compact = (/** @type {string} */ id) => id.toLowerCase().replaceAll("-", "");
/** The kinds C1's handles name; a lookup entry of another kind (a person by name) is never a handle target. */
const ID_KIND_NAMES = new Set(ID_KINDS.map((entry) => String(entry.kind)));

/**
 * The id kind a prefixed handle names (`ep_9feb` is an episode), or null for a bare id, a name or a `session:` or CHK lookup.
 * @param {string} text
 */
export function handleKind(text) {
  const parsed = parseHandle(text);
  return parsed.ok && (parsed.handle.form === "full" || parsed.handle.form === "short") ? parsed.handle.kind : null;
}

/** Whether the text is handle syntax (a prefix, `session:`, a CHK code or a legacy hash) rather than a bare id or a name. @param {string} text */
export const isHandle = (text) => {
  const parsed = parseHandle(text);
  return parsed.ok && parsed.handle.form !== "bare";
};
const HEX = /^[0-9a-f-]{4,}$/iu;
/** Lowercase, with every run of whitespace one space. @param {string} text */
const words = (text) => text.toLowerCase().replace(/\s+/gu, " ").trim();

/**
 * Every entry the query can mean. `kinds` narrows the lookup for a typed command (`episode ep_9f` looks at Episodes only).
 * @param {readonly Entry[]} entries
 * @param {string} query
 * @param {{ tenant?: string | null, kinds?: readonly string[] | null }} [options] `tenant` is a tenant id
 * @returns {Entry[]}
 */
export function resolve(entries, query, { tenant = null, kinds = null } = {}) {
  const text = query.trim();
  const inScope = entries.filter((entry) => (tenant === null || entry.tenant_id === tenant) && (kinds === null || kinds.includes(entry.kind)));
  const parsed = parseHandle(text);
  /** @type {Entry[]} */
  let found;
  if (parsed.ok && parsed.handle.form !== "bare") {
    const targets = inScope.filter((entry) => ID_KIND_NAMES.has(entry.kind));
    const resolution = resolveHandle(
      parsed.handle,
      targets.map((entry) => ({ kind: /** @type {import("../../../sdks/typescript/client/src/obs/registry.ts").IdKind} */ (entry.kind), id: entry.id })),
    );
    const hits = resolution.status === "unique" ? [resolution.match] : resolution.status === "ambiguous" ? resolution.matches : [];
    found = targets.filter((entry) => hits.some((hit) => hit.kind === entry.kind && compact(hit.id) === compact(entry.id)));
  } else if (HEX.test(text) && compact(text).length >= 4) found = inScope.filter((entry) => entry.kind !== "tenant" && compact(entry.id).startsWith(compact(text)));
  else {
    // A person matches any whole word or run of words of their name; a tenant only its whole name, so "North" never widens to
    // "Global North". Any whitespace (a pasted no-break space included) counts as one space.
    const name = words(text);
    found = inScope.filter((entry) => {
      if (entry.name === undefined || entry.name === null) return false;
      const candidate = words(entry.name);
      return entry.kind === "tenant" ? candidate === name : ` ${candidate} `.includes(` ${name} `);
    });
  }
  const seen = new Set();
  return found.filter((entry) => {
    const key = `${entry.kind}:${entry.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
