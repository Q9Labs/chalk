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

/** connection-reports.apl up to its legacy_route step, then reportsApl's projection. */
export function evalReports(rows, window) {
  const out = [];
  for (const row of rows.filter(within(window))) {
    const { attributes, text } = fieldsOf(row);
    if (service(row) !== "chalk-api" || attributes.event !== "sdk.telemetry") continue;
    if (window.tenant && attributes.tenant_id !== window.tenant) continue;
    const type = text("type");
    const code = text("code");
    const state = text("state");
    const source = text("source");
    const publication = text("publication_state");
    const projection = text("projection_state");
    const failure =
      type === "chat_upload_failed"
        ? "chat_upload_failed"
        : type === "audio_receive_stuck" && ["microphone", "screen_audio"].includes(source)
          ? "audio_receive_stuck"
          : type === "media_projection_mismatch" && ["microphone", "camera"].includes(source) && ((publication === "on" && projection === "off") || (publication === "off" && projection === "on"))
            ? "media_projection_mismatch"
            : ["space_join_span", "connection_failed"].includes(type) && code === "media_start_failed"
              ? "media_start_failed"
              : type === "connection_failed" && state === "joining"
                ? "join_failed"
                : type === "recovery_exhausted" && code === "media_recovery_exhausted"
                  ? "media_recovery_exhausted"
                  : "";
    if (failure === "") continue;
    const trigger = failure === "chat_upload_failed" ? "upload_failed" : ["media_start_failed", "join_failed"].includes(failure) ? "join_failed" : failure === "media_recovery_exhausted" ? "recovery_exhausted" : failure;
    if (text("legacy_route") !== "" && text("trigger") !== trigger) continue;
    out.push({
      _time: row._time,
      tenant: String(attributes.tenant_id ?? ""),
      episode_id: String(attributes.episode_id ?? ""),
      participant: text("participant_id_hash"),
      failure,
      source,
      receive_state: text("receive_state"),
      play_result: text("play_result"),
      media_error_kind: text("media_error_kind"),
      media_error_step: text("media_error_step"),
      duration_ms: text("duration_ms"),
    });
  }
  return out;
}

/** telemetryApl's per-row steps (`telemetryRows`): each seat's telemetry rows with the fields they are summed by. */
function telemetryRows(rows, window) {
  const out = [];
  for (const row of rows.filter(within(window))) {
    const { attributes, text } = fieldsOf(row);
    if (attributes.event !== "sdk.telemetry" && attributes.event !== "sdk.telemetry.rejected") continue;
    if (window.tenant && attributes.tenant_id !== window.tenant) continue;
    const episode = String(attributes.episode_id ?? "");
    const participant = text("participant_id_hash");
    if (episode === "" || participant === "") continue;
    const accepted = attributes.event === "sdk.telemetry";
    const type = text("type");
    const outcome = text("outcome");
    const state = text("state");
    const gap = text("gap");
    out.push({
      time: ms(row),
      tenant: String(attributes.tenant_id ?? ""),
      episode_id: episode,
      participant,
      type,
      accepted,
      os: text("client_os"),
      family: text("client_family"),
      country: text("country"),
      rtt: number(text("rtt_ms")),
      connection: text("connection_type"),
      relay: text("relay_protocol"),
      mechanism: text("mechanism"),
      attempt: accepted && type === "recovery_attempt" && outcome !== "failed",
      failed: accepted && type === "recovery_attempt" && outcome === "failed",
      clock: `${text("source_id")}:${text("elapsed_ms")}`,
      close_code: text("close_code"),
      code: text("code"),
      state,
      http_status: text("http_status"),
      platform: text("platform_state"),
      device: text("device_kind"),
      permission: text("permission_state"),
      host: text("sync_host"),
      online: text("online"),
      net: `${text("network_type")}/${text("effective_type")}`,
      rejected: accepted ? "" : text("reason"),
      joining: accepted && state === "joining",
      dial: ["sync_connect_failed", "sync_dial_timeout"].includes(type),
      sample: accepted && type === "call_stats" && gap === "",
      dial_key: `${text("source_id")}:${text("attempt") === "" ? text("event_id") : text("attempt")}`,
      source: text("source_id"),
      flowing: (number(text("send_bitrate_kbps")) ?? 0) > 0 || (number(text("recv_bitrate_kbps")) ?? 0) > 0,
    });
  }
  return out;
}

const seatKey = (row) => `${row.tenant}|${row.episode_id}|${row.participant}`;

/** telemetryApl's summarize, one row per seat. */
export function evalTelemetry(rows, window) {
  const seats = Map.groupBy(telemetryRows(rows, window), seatKey);
  return [...seats.values()].map((all) => {
    const [{ tenant, episode_id, participant }] = all;
    const where = (test) => all.filter(test);
    const times = (test) => where(test).map((row) => row.time);
    const samples = where((row) => row.sample);
    const rtts = all.map((row) => row.rtt).filter((rtt) => rtt !== null);
    const abnormal = where((row) => row.accepted && row.type === "sync_socket_close" && !["1000", "1001"].includes(row.close_code));
    const rejected = where((row) => row.rejected !== "");
    const joiningDial = where((row) => row.joining && row.dial);
    const failedJoin = where((row) => row.joining && row.type === "connection_failed");
    const clocks = (test, cap) =>
      where(test)
        .slice(0, cap)
        .map((row) => row.clock);
    const lives = (row) => row.accepted && row.type === "state_changed" && row.state === "live";
    const leavings = (row) => row.accepted && row.type === "state_changed" && row.state === "leaving";
    const hidden = (row) => row.accepted && row.type === "platform_changed" && row.platform === "hidden";
    const iceStart = minOf(times((row) => row.attempt && row.mechanism === "ice_restart"));
    const iceFail = minOf(times((row) => row.failed && row.mechanism === "ice_restart"));
    return {
      tenant,
      episode_id,
      participant,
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
      rtt_p50: median(rtts),
      rtt_max: maxOf(rtts),
      stats: samples.length,
      tcp: samples.filter((row) => row.connection === "tcp" || ["tcp", "tls"].includes(row.relay)).length,
      abnormal_close_count: abnormal.length,
      abnormal_closes: abnormal.slice(0, 20).map((row) => row.close_code),
      rejected_count: rejected.length,
      rejected: rejected.slice(0, 20).map((row) => row.rejected),
      first: iso(minOf(all.map((row) => row.time))),
      connect_failed: where((row) => row.joining && row.type === "sync_connect_failed").length,
      dial_timeouts: where((row) => row.joining && row.type === "sync_dial_timeout").length,
      join_closes: where((row) => row.joining && row.type === "sync_connect_failed" && row.close_code !== "")
        .slice(0, 20)
        .map((row) => row.close_code),
      sync_hosts: setOf(
        joiningDial.map((row) => row.host),
        3,
      ),
      offline_dials: new Set(joiningDial.filter((row) => row.online === "false").map((row) => row.dial_key)).size,
      failed_sources: setOf(
        failedJoin.map((row) => row.source),
        20,
      ),
      networks: setOf(
        joiningDial.map((row) => row.net).filter((net) => net !== "/"),
        3,
      ),
      failed_at: iso(minOf(failedJoin.map((row) => row.time))),
      failed_codes: setOf(
        failedJoin.map((row) => row.code),
        3,
      ),
      live_at: iso(minOf(times(lives))),
      lives: clocks(lives, 20),
      leaving_at: iso(minOf(times(leavings))),
      leavings: clocks(leavings, 20),
      hidden_at: iso(maxOf(times(hidden))),
      hiddens: clocks(hidden, 100),
      hidden_count: where(hidden).length,
      media_http: where((row) => row.accepted && row.type === "media_http_error" && row.http_status !== "")
        .slice(0, 10)
        .map((row) => `${row.clock}:${row.http_status}`),
      mic_denied: where((row) => row.accepted && row.type === "device_failed" && row.device === "microphone" && row.permission === "denied").length,
      recoveries: where((row) => row.attempt).length + (iceFail !== null && (iceStart === null || iceFail < iceStart) ? 1 : 0),
    };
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
