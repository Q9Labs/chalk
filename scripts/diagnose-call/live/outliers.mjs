// @ts-check
/**
 * What separates the bad calls of a sweep from the clean ones: for each attribute (the Tenant, the call server, each person's device,
 * country and so on), the share of the bad side that has each value against the share of the clean side. Bad is `broken` or `degraded`;
 * an `unknown` Episode is on neither side. A call attribute counts Episodes. A person attribute counts every person of those Episodes,
 * because a finding does not always name whose fault it is, so one large class weighs as much as its people.
 *
 * An attribute's shift is the largest difference in share that one of its values has (0.62: one value is 62 points more, or less,
 * common on the bad side). One value, and not the whole distribution's distance, because an attribute with many values, like the
 * Tenant, is far apart in any two small groups without any one value explaining it.
 */
import { thresholds } from "../index.mjs";

/** @typedef {import("./sweep.mjs").SweepPerson} SweepPerson */
/** @typedef {{ outcome: string, tenant: string, ended_at: string | null, end_reason: string | null, plane: string | null, region: string | null, capacity: { node: string | null }, people: SweepPerson[] }} ComparedEpisode */
/** @typedef {{ value: string, shift: number, bad: number, clean: number }} OutlierValue `bad` and `clean` count the Episodes or people that have the value; `shift` is its bad share minus its clean share */
/** @typedef {{ field: string, by: "calls" | "people", shift: number, bad_total: number, clean_total: number, values: OutlierValue[] }} OutlierField */
/** @typedef {{ bad: number, clean: number, fields: OutlierField[] }} Outliers `bad` and `clean` count the Episodes compared */

const TOP_FIELDS = 5;
const TOP_VALUES = 3;
/** A smaller difference in share can be real in a large window, and still explains little there. */
const MIN_SHIFT = 0.1;
/** Two standard errors, squared: a difference below it is what two random groups of these sizes often show. */
const MIN_CHI_SQUARE = 4;
const LOW_RTT_MS = 100;

/** A person's several devices or countries in one order, so `ios,windows` and `windows,ios` are one value. @param {string} list */
const ordered = (list) => list.split(",").toSorted().join(",");

/** @param {number | null} rtt */
function rttBucket(rtt) {
  if (rtt === null) return "unknown";
  if (rtt < LOW_RTT_MS) return `under-${LOW_RTT_MS}ms`;
  return rtt <= thresholds.healthy_rtt_ms ? `${LOW_RTT_MS}-${thresholds.healthy_rtt_ms}ms` : `over-${thresholds.healthy_rtt_ms}ms`;
}

/** @type {Record<string, (episode: ComparedEpisode) => string>} */
const CALL_FIELDS = {
  tenant: (episode) => episode.tenant,
  end_reason: (episode) => (episode.ended_at === null ? "open" : (episode.end_reason ?? "unknown")),
  plane: (episode) => episode.plane ?? "unknown",
  region: (episode) => episode.region ?? "unknown",
  node: (episode) => episode.capacity.node ?? "unknown",
};
/** @type {Record<string, (person: SweepPerson) => string>} */
const PERSON_FIELDS = {
  os: (person) => ordered(person.os),
  browser: (person) => ordered(person.browser),
  country: (person) => ordered(person.country),
  ip: (person) => ordered(person.ip),
  role: (person) => person.role,
  rtt: (person) => rttBucket(person.rtt_p50_ms),
  tcp: (person) => (person.tcp_samples > 0 ? "yes" : "no"),
};

/** @param {readonly string[]} values */
const tally = (values) => new Map([...Map.groupBy(values, (value) => value)].map(([value, list]) => [value, list.length]));

/**
 * Whether a value's difference in share is more than chance: the chi-square of its two-by-two table, in whole numbers.
 * @param {number} bad @param {number} badTotal @param {number} clean @param {number} cleanTotal
 */
export function beyondChance(bad, badTotal, clean, cleanTotal) {
  const total = badTotal + cleanTotal;
  const having = bad + clean;
  return total * (bad * cleanTotal - clean * badTotal) ** 2 >= MIN_CHI_SQUARE * badTotal * cleanTotal * having * (total - having);
}

/**
 * One attribute's values that separate the sides, the widest first; nothing when none does.
 * @param {string} field @param {"calls" | "people"} by @param {readonly string[]} bad @param {readonly string[]} clean
 * @returns {OutlierField[]}
 */
function compare(field, by, bad, clean) {
  if (bad.length === 0 || clean.length === 0) return [];
  const inBad = tally(bad);
  const inClean = tally(clean);
  const values = [...new Set([...bad, ...clean])]
    .map((value) => {
      const badCount = inBad.get(value) ?? 0;
      const cleanCount = inClean.get(value) ?? 0;
      return { value, shift: badCount / bad.length - cleanCount / clean.length, bad: badCount, clean: cleanCount };
    })
    .filter((one) => Math.abs(one.shift) >= MIN_SHIFT && beyondChance(one.bad, bad.length, one.clean, clean.length))
    // Of two values with the same shift, the one the bad side has more of comes first: it is the one to look into.
    .sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift) || b.shift - a.shift || (a.value < b.value ? -1 : 1))
    .slice(0, TOP_VALUES);
  return values.length === 0 ? [] : [{ field, by, shift: Math.abs(values[0].shift), bad_total: bad.length, clean_total: clean.length, values }];
}

/**
 * The attributes that separate the bad Episodes from the clean ones, the widest shift first and equal ones in the order listed above;
 * null when a side is empty, so there is nothing to compare.
 * @param {readonly ComparedEpisode[]} episodes
 * @returns {Outliers | null}
 */
export function outliersOf(episodes) {
  const bad = episodes.filter((episode) => episode.outcome === "broken" || episode.outcome === "degraded");
  const clean = episodes.filter((episode) => episode.outcome === "clean");
  if (bad.length === 0 || clean.length === 0) return null;
  const badPeople = bad.flatMap((episode) => episode.people);
  const cleanPeople = clean.flatMap((episode) => episode.people);
  const fields = [...Object.entries(CALL_FIELDS).flatMap(([field, valueOf]) => compare(field, "calls", bad.map(valueOf), clean.map(valueOf))), ...Object.entries(PERSON_FIELDS).flatMap(([field, valueOf]) => compare(field, "people", badPeople.map(valueOf), cleanPeople.map(valueOf)))];
  return { bad: bad.length, clean: clean.length, fields: fields.sort((a, b) => b.shift - a.shift).slice(0, TOP_FIELDS) };
}
