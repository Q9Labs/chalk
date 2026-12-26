import { SOURCES } from "./join.mjs";
import { clock } from "./call.mjs";
import { capacityLine } from "./capacity.mjs";
import { releaseLine } from "./releases.mjs";
import { attr } from "./rows.mjs";
import { seatLabel } from "./seats.mjs";

const proofOf = ({ ids, total }) => `[${ids.join(", ")}${total > ids.length ? `, ... ${total} rows in all` : ""}]`;

function stepLine(step) {
  const mark = step.finding === "problem" ? "▶" : step.finding === "note" ? "·" : " ";
  return `  ${mark} ${clock(step.time)}  ${step.stage.padEnd(13)}${step.side.padEnd(9)}${step.text}  ${proofOf(step.proof)}`;
}

function header(timeline, seats) {
  const role = timeline.role ? ` (${timeline.role})` : "";
  const joined = timeline.joined === undefined ? "no database row" : `joined ${clock(timeline.joined)}${timeline.left ? `, left ${timeline.left.slice(11, 19)} (${timeline.leftReason ?? "reason not logged"})` : ", did not leave"}`;
  return `${seatLabel(timeline.participant, seats)}${role}: ${joined}`;
}

/** The plane the Episode got and who chose it, then each change to a plane setting made while it lasted. */
function planeLines({ provider, selectedBy, proof, changes }) {
  const chosen = selectedBy ? `chosen by ${selectedBy} ${proofOf({ ids: proof.map((row) => row.id), total: proof.length })}` : "the choice was not logged";
  const lines = [`  Media plane: ${provider ?? "provider not logged"}, ${chosen}`];
  if (changes.length === 0) return lines;
  lines.push(
    ...changes.map(
      (change) =>
        `  Plane change during the Episode: at ${clock(change.time)} UTC the ${attr(change, "scope")} setting went from ${attr(change, "old_plane")} to ${attr(change, "new_plane")} (${attr(change, "actor")}: ${attr(change, "reason")}) [${change.id}]; a running Episode keeps its binding, so this decides later Episodes`,
    ),
  );
  return lines;
}

/** The summary, one timeline per Participant, and the list of what the diagnosis could not see. */
export function render({ episodeId, outcome, plane, capacity, started, releases = [], unmuteSummary, verdict, findings, gaps, stats, timeline, seats = [], elapsedMs }) {
  const out = [`Episode ${episodeId}`, "", `VERDICT: ${verdict}`, `OUTCOME: ${outcome}`, ""];
  const subject = (finding) => (finding.participant ? seatLabel(finding.participant, seats) : (finding.who ?? "The call"));
  const bad = findings.filter((finding) => !finding.benign);
  out.push("Summary");
  out.push("  Timeline columns: time UTC, stage, side, what happened, ids of the rows that prove it. ▶ marks a finding, · a note.");
  out.push(`  Rows by source: ${SOURCES.map((source) => `${source} ${stats[source].rows}`).join(", ")}`);
  if (plane) out.push(...planeLines(plane));
  if (capacity) out.push(`  Capacity: ${capacityLine(capacity)}`);
  out.push(...releases.map((release) => `  ${releaseLine(release, started)}`));
  out.push(...unmuteSummary.map((line) => `  ${line}`));
  if (bad.length === 0) out.push("  Findings: none that fail the call");
  for (const finding of bad) {
    out.push(`  Finding (${finding.level}${finding.recovered ? ", recovered" : ""}): ${subject(finding)} ${finding.experience} at ${clock(finding.from)} UTC [${finding.stage}/${finding.side}] ${finding.cause} ${proofOf(finding.proof)}`);
    out.push(...finding.notes.map((note) => `    Note: ${note}`));
  }
  for (const finding of findings.filter((candidate) => candidate.benign)) out.push(`  Note: ${subject(finding)} ${finding.experience} [${finding.stage}/${finding.side}]`);
  for (const one of timeline.participants) {
    out.push("", header(one, seats));
    out.push(...one.steps.map(stepLine));
    if (one.left_out > 0) out.push(`    ... ${one.left_out} routine steps left out of the middle`);
  }
  if (timeline.episode.length > 0) out.push("", "Episode-wide rows", ...timeline.episode.map(stepLine));
  out.push("", "Missing data");
  out.push(...(gaps.length > 0 ? gaps.map((gap) => `  - ${gap.blocks ? "[blocks the verdict] " : ""}${gap.what}`) : ["  - none"]));
  out.push("", `Elapsed: ${(elapsedMs / 1000).toFixed(1)} s`);
  return out.join("\n");
}
