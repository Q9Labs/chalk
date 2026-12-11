// @ts-check
/**
 * The engine's verdict inside a `--live --episode` view. The engine (index.mjs `diagnoseRows`) is the one `diagnose call` and
 * `diagnose sweep` run, over the same Postgres and log rows, so the three commands name the same findings for one Episode. The proof
 * kernel's head stays what it proves; the engine can only make it worse: a broken or degraded call is broken or degraded whatever the
 * kernel could certify. A clean engine verdict never lifts the kernel's `unknown`, because no server source has a delivery ledger yet
 * (world.mjs): the rows read may not be all the rows there were.
 */
import { capacityLine } from "../capacity.mjs";

const SEVERITY = ["broken", "degraded"];

/** @param {string | null} kernel @param {string} engine */
const worse = (kernel, engine) => (SEVERITY.includes(engine) && (kernel === null || !SEVERITY.includes(kernel) || SEVERITY.indexOf(engine) < SEVERITY.indexOf(kernel)) ? engine : kernel);

/**
 * @template {{ head: { outcome: string | null } }} V
 * @param {V} view @param {ReturnType<typeof import("../index.mjs").diagnoseRows> | undefined} engine none for a view that is not the
 *   Episode itself: an `evidence` or `finding` view heads one finding, which the whole call's outcome must not replace
 */
export function withEngine(view, engine) {
  if (!engine) return view;
  const names = new Map(engine.seats.map((seat) => [seat.hash, seat.name ?? "unnamed"]));
  const findings = engine.findings.map((/** @type {any} */ finding) => ({
    level: finding.level,
    kind: finding.kind,
    who: finding.who ?? (finding.participant ? (names.get(finding.participant) ?? `pt_${finding.participant.slice(0, 8)}`) : "the call"),
    at: Number.isFinite(finding.from) ? new Date(finding.from).toISOString() : null,
    stage: finding.stage,
    side: finding.side,
    recovered: finding.recovered,
    text: finding.experience,
  }));
  const gaps = engine.gaps.filter((gap) => gap.blocks).map((gap) => `${gap.source}: ${gap.what}`);
  return { ...view, head: { ...view.head, outcome: view.head.outcome === null ? null : worse(view.head.outcome, engine.outcome) }, engine: { outcome: engine.outcome, verdict: engine.verdict, capacity: engine.capacity, findings, gaps } };
}

/** The engine's block of a text view, empty for a view without one. @param {any} view */
export function engineLines(view) {
  const engine = view.engine;
  if (!engine) return "";
  const lines = [
    `engine outcome=${engine.outcome} (the verdict diagnose call and diagnose sweep reach on these rows)`,
    `  capacity ${capacityLine(engine.capacity)}`,
    ...engine.findings.map((finding) => `  ${finding.level} ${finding.kind} ${JSON.stringify(finding.who)}${finding.at ? ` ${finding.at.slice(0, 16)}Z` : ""}${finding.recovered ? " recovered" : ""} [${finding.stage}/${finding.side}] ${finding.text}`),
    ...engine.gaps.map((gap) => `  gap ${gap}`),
  ];
  return `${lines.join("\n")}\n`;
}
