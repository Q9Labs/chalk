// @ts-check
/**
 * People who sit in several calls at once, like a school's observer account, and what each call looks like without them. One laptop
 * going to sleep ends their seat in every call they watch, so a sweep that counts their findings reports one person's lost
 * connection as many broken calls. The engine's outcome of an Episode never changes here: the sweep shows both, and counts by the
 * one without the watchers.
 */
import { outcomeOf } from "../kinds.mjs";
import { nameOf, peopleOf, personKey } from "../seats.mjs";

/** @typedef {import("../seats.mjs").Seat} Seat */
/** @typedef {{ kind: string, level: "broken" | "degraded" | "note", participant?: string }} Finding */
/** @typedef {{ id: string, tenant: string, ended_ms: number, seats: readonly Seat[], findings: readonly Finding[], gaps: readonly { blocks: boolean }[] }} Judged one Episode with the engine's findings */
/** @typedef {{ name: string, tenant: string, calls: number, at_once: number }} Watcher `calls`: Episodes of the window they sat in; `at_once`: most of them at the same moment */

/** Two calls at once is a person moving between them, or a second tab; nobody takes part in three. */
const WATCHED_AT_ONCE = 3;

/** The most Episodes one person was in at the same moment. @param {{ episode: string, from: number, to: number }[]} stays */
const mostAtOnce = (stays) => stays.reduce((most, { from }) => Math.max(most, new Set(stays.filter((stay) => stay.from <= from && from < stay.to).map((stay) => stay.episode)).size), 0);

/**
 * The window's watchers, and each Episode's outcome without their findings, by Episode id.
 * @param {readonly Judged[]} episodes
 */
export function watchersOf(episodes) {
  const visits = episodes.flatMap((episode) =>
    peopleOf(episode.seats).map((seats) => ({
      episode: episode.id,
      tenant: episode.tenant,
      key: `${episode.tenant} ${personKey(seats[0])}`,
      seats,
      stays: seats.filter((seat) => seat.joined_at !== null).map((seat) => ({ episode: episode.id, from: Date.parse(seat.joined_at ?? ""), to: seat.left_at ? Date.parse(seat.left_at) : episode.ended_ms })),
    })),
  );
  /** @type {Watcher[]} */
  const watchers = [];
  const hashes = new Set();
  for (const own of Map.groupBy(visits, (visit) => visit.key).values()) {
    const at_once = mostAtOnce(own.flatMap((visit) => visit.stays));
    if (at_once < WATCHED_AT_ONCE) continue;
    watchers.push({ name: nameOf(own[0].seats), tenant: own[0].tenant, calls: own.length, at_once });
    for (const seat of own.flatMap((visit) => visit.seats)) hashes.add(seat.hash);
  }
  const outcomes = new Map(
    episodes.map((episode) => [
      episode.id,
      outcomeOf(
        episode.findings.filter((finding) => finding.participant === undefined || !hashes.has(finding.participant)),
        episode.gaps,
      ),
    ]),
  );
  return { watchers: watchers.toSorted((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)), outcomes };
}
