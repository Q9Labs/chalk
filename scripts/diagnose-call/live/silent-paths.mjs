// @ts-check
/**
 * Which network path the silent Sync connections of a sweep share. One silent connection says nothing about its cause; many of them on
 * one address family or in one country, next to few elsewhere, name the path to look at. People whose path nobody logged are left out.
 */
import { beyondChance } from "./outliers.mjs";

/** @typedef {import("./sweep.mjs").SweepPerson} SweepPerson */
/** @typedef {{ ip: string, country: string | null, silent: number, people: number }} SilentPath */

/** The sweep names at most this many countries, and none where one person alone went silent. */
const TOP_COUNTRIES = 5;
const MIN_SILENT = 2;

/**
 * Every person once for each address family they used, with whether they went silent on it. Someone who sat in several calls, or
 * watched them all at once, is still one person, so one laptop's trouble cannot make a path look bad.
 * @param {readonly SweepPerson[]} people
 */
function onPaths(people) {
  return [...Map.groupBy(people, (person) => person.id).values()].flatMap((visits) => {
    const families = new Set(visits.flatMap(({ ip }) => (ip === "unknown" ? [] : ip.split(","))));
    const country =
      [...new Set(visits.flatMap((visit) => visit.country.split(",")))]
        .filter((one) => one !== "unknown")
        .sort()
        .join(",") || "unknown";
    return [...families].map((ip) => ({ ip, country, silent: visits.some((visit) => visit.silent_ip.includes(ip)) }));
  });
}

/** @typedef {ReturnType<typeof onPaths>[number]} OnPath */

/** @param {readonly OnPath[]} all @param {(one: OnPath) => { ip: string, country: string | null }} pathOf @returns {SilentPath[]} */
function counted(all, pathOf) {
  return [...Map.groupBy(all, (one) => JSON.stringify(pathOf(one)))].map(([path, list]) => ({ ...JSON.parse(path), silent: list.filter((one) => one.silent).length, people: list.length }));
}

const share = (/** @type {SilentPath} */ path) => path.silent / path.people;

/**
 * Null when nobody went silent. `suspect` is the address family that goes silent more often than the other by more than chance.
 * @param {readonly SweepPerson[]} people
 */
export function silentPathsOf(people) {
  const all = onPaths(people);
  const silent = new Set(people.filter((person) => person.silent_ip.length > 0).map((person) => person.id)).size;
  if (silent === 0) return null;
  const families = counted(all, ({ ip }) => ({ ip, country: null })).sort((a, b) => share(b) - share(a));
  const countries = counted(all, ({ ip, country }) => ({ ip, country }))
    .filter((path) => path.silent >= MIN_SILENT)
    .sort((a, b) => share(b) - share(a))
    .slice(0, TOP_COUNTRIES);
  const [worst, other] = families;
  const suspect = worst && other && share(worst) > share(other) && beyondChance(worst.silent, worst.people, other.silent, other.people) ? worst.ip : null;
  return { silent, people: new Set(people.map((person) => person.id)).size, suspect, families, countries };
}
