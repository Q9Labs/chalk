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

/** Every person once for each address family they used, with whether they went silent on it. @param {readonly SweepPerson[]} people */
const onPaths = (people) => people.flatMap(({ ip, country, silent_ip }) => (ip === "unknown" ? [] : ip.split(",").map((family) => ({ ip: family, country, silent: silent_ip.includes(family) }))));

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
  const silent = people.filter((person) => person.silent_ip.length > 0).length;
  if (silent === 0) return null;
  const families = counted(all, ({ ip }) => ({ ip, country: null })).sort((a, b) => share(b) - share(a));
  const countries = counted(all, ({ ip, country }) => ({ ip, country }))
    .filter((path) => path.silent >= MIN_SILENT)
    .sort((a, b) => share(b) - share(a))
    .slice(0, TOP_COUNTRIES);
  const [worst, other] = families;
  const suspect = worst && other && share(worst) > share(other) && beyondChance(worst.silent, worst.people, other.silent, other.people) ? worst.ip : null;
  return { silent, people: people.length, suspect, families, countries };
}
