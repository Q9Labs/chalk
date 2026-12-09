import { literal, queryTabular, tabularRows } from "../axiom-tabular.mjs";
import { postToOncall } from "../oncall-alert.mjs";

const WINDOW_MS = 10 * 60 * 1000;
// The refusals that mean a node had no room: its packet budget, its session table, or its host guard. A full Episode,
// a drain or a stale fence is not a capacity problem.
export const CAPACITY_REASONS = ["node_full", "sessions", "cpu_busy", "cpu_steal", "scheduler_latency", "pacer_drops", "udp_buffer_errors"];
// One person retrying a refused join repeats the refusal. Two people turned away by one node is a full node.
const MIN_PARTICIPANTS = 2;
const FIELDS = ["node", "reason", "events", "participants", "episodes"];
const incarnation = /^[0-9a-f]{6,64}$/;
const count = (value) => Number.isSafeInteger(value) && value >= 0;

export function query(dataset) {
  return `[${literal(dataset)}]
| where ['service.name'] == 'chalk-sfu' and ['attributes.event'] == 'sfu.admission.refused'
| extend node=tostring(['attributes.node_incarnation']), reason=tostring(['attributes.reason']), participant=tostring(['attributes.participant_id']), episode=tostring(['attributes.episode_id'])
| where reason in (${CAPACITY_REASONS.map(literal).join(", ")})
| summarize events=count() by node, reason, participant, episode
| summarize events=sum(events), participants=countif(isnotempty(participant)), episodes=dcount(episode) by node, reason
| project node, reason, events, participants, episodes`;
}

export function parseTabular(body) {
  return tabularRows(body, FIELDS)
    .map((row) => {
      if (typeof row.node !== "string" || typeof row.reason !== "string" || ![row.events, row.participants, row.episodes].every(count)) {
        throw new Error("Axiom returned a malformed tabular response");
      }
      return row;
    })
    .filter((row) => incarnation.test(row.node));
}

/** byNode merges a node's reasons. Distinct counts cannot be added across reasons, so it keeps the larger: it can only under-count, never page early. */
export function byNode(rows) {
  const nodes = new Map();
  for (const { node, reason, events, participants, episodes } of rows) {
    const id = node.toLowerCase();
    const seen = nodes.get(id) ?? { node: id, reasons: {}, events: 0, participants: 0, episodes: 0 };
    seen.reasons[reason] = (seen.reasons[reason] ?? 0) + events;
    seen.events += events;
    seen.participants = Math.max(seen.participants, participants);
    seen.episodes = Math.max(seen.episodes, episodes);
    nodes.set(id, seen);
  }
  return [...nodes.values()].sort((a, b) => a.node.localeCompare(b.node));
}

export function evaluate(rows, { startTime, endTime }) {
  return byNode(rows)
    .filter((n) => n.participants >= MIN_PARTICIPANTS)
    .map((n) => ({
      key: `media-refusal:chalk:${n.node}`,
      detail: `Chalk SFU node ${n.node} turned away at least ${n.participants} people in ${n.episodes} calls for lack of room (${Object.entries(n.reasons)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([reason, events]) => `${reason}: ${events}`)
        .join(", ")}). UTC query window: ${startTime} to ${endTime}.`,
    }));
}

export async function readRefusals({ fetchImpl = fetch, token, dataset, startTime, endTime }) {
  return parseTabular(await queryTabular({ fetchImpl, token, dataset, apl: query(dataset), startTime, endTime }));
}

export async function run({ env, fetchImpl = fetch, now = new Date(), log = console.log }) {
  const drill = env.MEDIA_REFUSAL_CHECK_DRILL === "true";
  const required = ["ONCALL_WEBHOOK_URL", ...(!drill ? ["CHALK_AXIOM_QUERY_TOKEN", "CHALK_AXIOM_LOG_DATASET"] : [])];
  const missing = required.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Missing required secrets: ${missing.join(", ")}`);
  const window = { startTime: new Date(now.getTime() - WINDOW_MS).toISOString(), endTime: now.toISOString() };
  let incidents = [{ key: "media-refusal:chalk:00000000", detail: "Drill: test notification from the media refusal check. No refusal was observed." }];
  if (!drill) {
    const rows = await readRefusals({ fetchImpl, token: env.CHALK_AXIOM_QUERY_TOKEN, dataset: env.CHALK_AXIOM_LOG_DATASET, ...window });
    incidents = evaluate(rows, window);
    log(`${incidents.length} nodes alerting, ${rows.reduce((sum, row) => sum + row.events, 0)} capacity refusals`);
  }
  if (!incidents.length) return 0;
  await postToOncall({ fetchImpl, url: env.ONCALL_WEBHOOK_URL, incidents, drill });
  // A fired alert fails the run so GitHub also emails the failure.
  return drill ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await run({ env: process.env });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
