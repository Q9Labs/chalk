/**
 * The sweep's three Axiom queries (live/sweep-read.mjs `reportsApl`, `telemetryApl`, `mediaApl`) evaluated in JavaScript over raw log
 * rows, step for step, so the simulation can run `sweep` on the same rows it gives `call` and `--live`. Each function names the APL
 * step it mirrors; a change to the APL that this file does not follow shows up as a parity failure in the fault library.
 */
const EVIDENCE = "chalk-evidence-v2:";

/** A row's attributes and its v2 evidence body, the two places the APL's `field()` looks. */
function fieldsOf(row) {
  const attributes = row.attributes ?? {};
  let evidence = {};
  if (typeof row.body === "string" && row.body.startsWith(EVIDENCE)) {
    try {
      evidence = JSON.parse(row.body.slice(EVIDENCE.length)) ?? {};
    } catch {
      evidence = {};
    }
  }
  /** `coalesce(tostring(evidence.x), tostring(column_ifexists('attributes.x', '')))`: the first non-empty string, else "". */
  const text = (name) => {
    for (const value of [evidence[name], attributes[name]]) {
      if (value !== undefined && value !== null && String(value) !== "") return String(value);
    }
    return "";
  };
  return { attributes, text };
}

const ms = (row) => Date.parse(row._time);
const within = (window) => (row) => ms(row) >= window.from_ms && ms(row) < window.to_ms;
const service = (row) => row.service?.name ?? row["service.name"];
const number = (text) => (text === "" || !Number.isFinite(Number(text)) ? null : Number(text));
const median = (values) => {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.5 * sorted.length) - 1)];
};
const iso = (at) => (at === null || !Number.isFinite(at) ? null : new Date(at).toISOString());
const minOf = (values) => (values.length === 0 ? null : Math.min(...values));
const maxOf = (values) => (values.length === 0 ? null : Math.max(...values));
const setOf = (values, cap) => [...new Set(values.filter((value) => value !== ""))].slice(0, cap);

/** The alert's `failure=case(...)`: the failure a report names, or "" for a row the alert does not count. */
const FAILURES = [
  ["chat_upload_failed", ({ type }) => type === "chat_upload_failed"],
  ["audio_receive_stuck", ({ type, source }) => type === "audio_receive_stuck" && ["microphone", "screen_audio"].includes(source)],
  ["media_projection_mismatch", ({ type, source, publication, projection }) => type === "media_projection_mismatch" && ["microphone", "camera"].includes(source) && publication !== projection && [publication, projection].every((one) => one === "on" || one === "off")],
  ["media_start_failed", ({ type, code }) => ["space_join_span", "connection_failed"].includes(type) && code === "media_start_failed"],
  ["join_failed", ({ type, state }) => type === "connection_failed" && state === "joining"],
  ["media_recovery_exhausted", ({ type, code }) => type === "recovery_exhausted" && code === "media_recovery_exhausted"],
];
/** The trigger a legacy report must have been sent for, by failure, from the alert's legacy_route step. */
const TRIGGERS = { chat_upload_failed: "upload_failed", media_start_failed: "join_failed", join_failed: "join_failed", media_recovery_exhausted: "recovery_exhausted" };

/** One report row as reportsApl projects it, or null when the alert's steps drop it. */
function reportRow(row, window) {
  const { attributes, text } = fieldsOf(row);
  if (service(row) !== "chalk-api" || attributes.event !== "sdk.telemetry" || (window.tenant && attributes.tenant_id !== window.tenant)) return null;
  const facts = { type: text("type"), code: text("code"), state: text("state"), source: text("source"), publication: text("publication_state"), projection: text("projection_state") };
  const failure = FAILURES.find(([, test]) => test(facts))?.[0];
  if (failure === undefined || (text("legacy_route") !== "" && text("trigger") !== (TRIGGERS[failure] ?? failure))) return null;
  const projected = Object.fromEntries(["receive_state", "play_result", "media_error_kind", "media_error_step", "duration_ms"].map((name) => [name, text(name)]));
  return { _time: row._time, tenant: String(attributes.tenant_id ?? ""), episode_id: String(attributes.episode_id ?? ""), participant: text("participant_id_hash"), failure, source: facts.source, ...projected };
}

/** connection-reports.apl up to its legacy_route step, then reportsApl's projection. */
export const evalReports = (rows, window) => rows.filter(within(window)).flatMap((row) => reportRow(row, window) ?? []);

/** The client fields telemetryApl reads, by the name it gives each. */
const TEXT = {
  type: "type",
  outcome: "outcome",
  state: "state",
  gap: "gap",
  os: "client_os",
  family: "client_family",
  country: "country",
  connection: "connection_type",
  relay: "relay_protocol",
  mechanism: "mechanism",
  close_code: "close_code",
  code: "code",
  http_status: "http_status",
  platform: "platform_state",
  device: "device_kind",
  permission: "permission_state",
  host: "sync_host",
  online: "online",
  source: "source_id",
};

/** One row's fields as telemetryRows extends them, or null when the APL's filters drop it. */
function telemetryRow(row, window) {
  const { attributes, text } = fieldsOf(row);
  if (attributes.event !== "sdk.telemetry" && attributes.event !== "sdk.telemetry.rejected") return null;
  if (window.tenant && attributes.tenant_id !== window.tenant) return null;
  const base = { time: ms(row), tenant: String(attributes.tenant_id ?? ""), episode_id: String(attributes.episode_id ?? ""), participant: text("participant_id_hash"), accepted: attributes.event === "sdk.telemetry" };
  if (base.episode_id === "" || base.participant === "") return null;
  const fields = { ...base, ...Object.fromEntries(Object.entries(TEXT).map(([name, field]) => [name, text(field)])) };
  return {
    ...fields,
    rtt: number(text("rtt_ms")),
    clock: `${fields.source}:${text("elapsed_ms")}`,
    net: `${text("network_type")}/${text("effective_type")}`,
    rejected: fields.accepted ? "" : text("reason"),
    dial_key: `${fields.source}:${text("attempt") === "" ? text("event_id") : text("attempt")}`,
    flowing: (number(text("send_bitrate_kbps")) ?? 0) > 0 || (number(text("recv_bitrate_kbps")) ?? 0) > 0,
    ...derived(fields),
  };
}

/** The per-row tests telemetryRows names (`attempt`, `failed`, `joining`, `dial`, `sample`). */
function derived({ accepted, type, outcome, state, gap }) {
  const recovery = accepted && type === "recovery_attempt";
  return { attempt: recovery && outcome !== "failed", failed: recovery && outcome === "failed", joining: accepted && state === "joining", dial: type === "sync_connect_failed" || type === "sync_dial_timeout", sample: accepted && type === "call_stats" && gap === "" };
}

/** telemetryApl's per-row steps (`telemetryRows`): each seat's telemetry rows with the fields they are summed by. */
const telemetryRows = (rows, window) => rows.filter(within(window)).flatMap((row) => telemetryRow(row, window) ?? []);

const seatKey = (row) => `${row.tenant}|${row.episode_id}|${row.participant}`;

/** The row tests the summarize names, one per aggregate. */
const IS = {
  abnormal: (row) => row.accepted && row.type === "sync_socket_close" && !["1000", "1001"].includes(row.close_code),
  dialing: (row) => row.joining && row.dial,
  failedJoin: (row) => row.joining && row.type === "connection_failed",
  live: (row) => row.accepted && row.type === "state_changed" && row.state === "live",
  leaving: (row) => row.accepted && row.type === "state_changed" && row.state === "leaving",
  hidden: (row) => row.accepted && row.type === "platform_changed" && row.platform === "hidden",
  mediaHttp: (row) => row.accepted && row.type === "media_http_error" && row.http_status !== "",
  micDenied: (row) => row.accepted && row.type === "device_failed" && row.device === "microphone" && row.permission === "denied",
  tcp: (row) => row.connection === "tcp" || ["tcp", "tls"].includes(row.relay),
};

/** Who the seat's browser was and how its media went: telemetryApl's device, round trip, TCP, close and refusal sums. */
function deviceSums(all) {
  const rtts = all.map((row) => row.rtt).filter((rtt) => rtt !== null);
  const samples = all.filter((row) => row.sample);
  const abnormal = all.filter(IS.abnormal);
  const rejected = all.filter((row) => row.rejected !== "");
  return {
    rows: all.length,
    os: setOf(
      all.map((row) => row.os),
      3,
    ),
    family: setOf(
      all.map((row) => row.family),
      3,
    ),
    country: setOf(
      all.map((row) => row.country),
      3,
    ),
    last: iso(maxOf(all.map((row) => row.time))),
    first: iso(minOf(all.map((row) => row.time))),
    rtt_p50: median(rtts),
    rtt_max: maxOf(rtts),
    stats: samples.length,
    tcp: samples.filter(IS.tcp).length,
    abnormal_close_count: abnormal.length,
    abnormal_closes: abnormal.slice(0, 20).map((row) => row.close_code),
    rejected_count: rejected.length,
    rejected: rejected.slice(0, 20).map((row) => row.rejected),
  };
}

/** How the seat's join went: telemetryApl's join sums, from rows the client sent while it was joining. */
function joinSums(all) {
  const dialing = all.filter(IS.dialing);
  const failed = all.filter(IS.failedJoin);
  return {
    connect_failed: all.filter((row) => row.joining && row.type === "sync_connect_failed").length,
    dial_timeouts: all.filter((row) => row.joining && row.type === "sync_dial_timeout").length,
    join_closes: all
      .filter((row) => row.joining && row.type === "sync_connect_failed" && row.close_code !== "")
      .slice(0, 20)
      .map((row) => row.close_code),
    sync_hosts: setOf(
      dialing.map((row) => row.host),
      3,
    ),
    offline_dials: new Set(dialing.filter((row) => row.online === "false").map((row) => row.dial_key)).size,
    failed_sources: setOf(
      failed.map((row) => row.source),
      20,
    ),
    networks: setOf(
      dialing.map((row) => row.net).filter((net) => net !== "/"),
      3,
    ),
    failed_at: iso(minOf(failed.map((row) => row.time))),
    failed_codes: setOf(
      failed.map((row) => row.code),
      3,
    ),
  };
}

/** The seat's lifecycle on its own clock: telemetryApl's live, leaving, hidden, media HTTP, microphone and recovery sums. */
function lifeSums(all) {
  const times = (test) => all.filter(test).map((row) => row.time);
  const clocks = (test, cap) =>
    all
      .filter(test)
      .slice(0, cap)
      .map((row) => row.clock);
  const iceStart = minOf(times((row) => row.attempt && row.mechanism === "ice_restart"));
  const iceFail = minOf(times((row) => row.failed && row.mechanism === "ice_restart"));
  const unpaired = iceFail !== null && (iceStart === null || iceFail < iceStart);
  return {
    live_at: iso(minOf(times(IS.live))),
    lives: clocks(IS.live, 20),
    leaving_at: iso(minOf(times(IS.leaving))),
    leavings: clocks(IS.leaving, 20),
    hidden_at: iso(maxOf(times(IS.hidden))),
    hiddens: clocks(IS.hidden, 100),
    hidden_count: all.filter(IS.hidden).length,
    media_http: all
      .filter(IS.mediaHttp)
      .slice(0, 10)
      .map((row) => `${row.clock}:${row.http_status}`),
    mic_denied: all.filter(IS.micDenied).length,
    recoveries: all.filter((row) => row.attempt).length + (unpaired ? 1 : 0),
  };
}

/** telemetryApl's summarize, one row per seat. */
export function evalTelemetry(rows, window) {
  return [...Map.groupBy(telemetryRows(rows, window), seatKey).values()].map((all) => {
    const [{ tenant, episode_id, participant }] = all;
    return { tenant, episode_id, participant, ...deviceSums(all), ...joinSums(all), ...lifeSums(all) };
  });
}

/** mediaApl's summarize, one row per seat and page load. */
export function evalMedia(rows, window) {
  const loads = Map.groupBy(
    telemetryRows(rows, window).filter((row) => row.sample),
    (row) => `${seatKey(row)}|${row.source}`,
  );
  return [...loads.values()].map((all) => {
    const [{ tenant, episode_id, participant, source }] = all;
    const rtts = all.map((row) => row.rtt).filter((rtt) => rtt !== null);
    return { tenant, episode_id, participant, source, samples: all.length, flowing: all.filter((row) => row.flowing).length, answered: rtts.length, rtt: median(rtts) };
  });
}
