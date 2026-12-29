// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { silentPathsOf } from "./silent-paths.mjs";

/** @param {number} count @param {number} silent @param {string} ip @param {string} country */
const people = (count, silent, ip, country) => Array.from({ length: count }, (_, at) => /** @type {import("./sweep.mjs").SweepPerson} */ (/** @type {unknown} */ ({ id: `${ip} ${country} ${at} ${silent}`, ip, country, silent_ip: at < silent ? [ip.split(",").at(-1)] : [] })));

test("an address family that goes silent far more often than the rest is named, with the country it happens in", () => {
  const found = silentPathsOf([...people(36, 10, "ipv6", "AE"), ...people(127, 1, "ipv6", "PK"), ...people(533, 2, "ipv4", "PK"), ...people(14, 4, "ipv4,ipv6", "AE"), ...people(5, 0, "unknown", "AE")]);
  assert.equal(found?.suspect, "ipv6");
  assert.deepEqual([found?.silent, found?.people], [17, 715]);
  assert.deepEqual(found?.families[0], { ip: "ipv6", country: null, silent: 15, people: 177 });
  assert.deepEqual(found?.countries[0], { ip: "ipv6", country: "AE", silent: 14, people: 50 });
});

test("a few silent people spread evenly name no path, and none at all says nothing", () => {
  assert.equal(silentPathsOf([...people(50, 1, "ipv6", "AE"), ...people(50, 1, "ipv4", "AE")])?.suspect, null);
  assert.equal(silentPathsOf([...people(6, 6, "ipv6", "AE"), ...people(6, 6, "ipv4", "AE")])?.suspect, null);
  assert.equal(silentPathsOf(people(50, 0, "ipv6", "AE")), null);
});

test("one person in many calls counts once, so one laptop cannot make a path look bad", () => {
  const watcher = Array.from({ length: 12 }, () => ({ ...people(1, 1, "ipv6", "AE")[0], id: "watcher" }));
  const found = silentPathsOf([...watcher, ...people(40, 0, "ipv6", "AE"), ...people(100, 1, "ipv4", "AE")]);
  assert.equal(found?.suspect, null);
  assert.deepEqual(
    found?.families.find((path) => path.ip === "ipv6"),
    { ip: "ipv6", country: null, silent: 1, people: 41 },
  );
});
