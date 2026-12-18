import { seconds } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { attr, number } from "./rows.mjs";

/** The join step that failed first (the innermost one) and whose side owns it. */
const JOIN_STEP_SIDES = { acquire_initial_media: "client", access_initialize: "API", create_media_client: "SFU", start_media: "SFU", create_sync_client: "Sync", start_sync: "Sync", wait_for_sync_live: "Sync", confirm_entered: "Sync" };
/** The step of the media path a report names when media failed. */
const MEDIA_STEP_SIDES = { local_capture: "client", peer_connection: "client", access_refresh: "API", sfu_tracks: "SFU", sfu_close_tracks: "SFU", sfu_renegotiate: "SFU", sfu_publications: "SFU", sfu_subscriptions: "SFU" };
/** How far a received audio track got before it stopped, and which side owns the next step. */
const RECEIVE_STOPS = {
  announced: ["the track was announced but the client never asked for it", "client"],
  pull_requested: ["the client asked for the track and got no answer", "SFU"],
  pull_failed: ["the client's request for the track failed", "SFU"],
  pull_succeeded: ["the track was pulled but never arrived", "SFU"],
  track_received: ["the track arrived but no bytes flowed", "SFU"],
  bytes_flowing: ["bytes flowed but the audio element did not play", "client"],
  element_bound: ["the audio element was bound but did not play", "client"],
};

/** The client report carries its events as a JSON string; a report that does not parse names no step. */
function reportOf(report) {
  try {
    const parsed = JSON.parse(String(attr(report, "report") ?? "{}"));
    return { trigger: attr(report, "trigger") ?? parsed.trigger, events: Array.isArray(parsed.events) ? parsed.events : [] };
  } catch {
    return { trigger: attr(report, "trigger"), events: [] };
  }
}

/** A 4xx answer is logged as `http.request` with its status; `http.failure` is the 5xx and transport case. */
const failedRequest = (row) => row.event === "http.failure" || (row.event === "http.request" && number(row, "status") >= 400);

function joinCause(rows, report, events) {
  const failure = rows.find((row) => failedRequest(row) && ((row.journey && row.journey === report.journey) || (row.trace && row.trace === report.trace)));
  if (failure) return { why: cause(`the API refused the request (${attr(failure, "error_code") ?? (number(failure, "status") ? `HTTP ${number(failure, "status")}` : "code not logged")})`, "joining", "API"), proof: [report, failure] };
  const step = events.find((event) => event.event === "space_join_span" && event.outcome === "failed" && event.step in JOIN_STEP_SIDES);
  if (step) return { why: cause(`the join failed at ${step.step} (${step.code ?? "code not logged"}) after ${seconds(step.duration_ms ?? 0)} s`, "joining", JOIN_STEP_SIDES[step.step]), proof: [report] };
  return { why: cause("unknown: no failed API request shares the report's journey id and the report names no failed step", "joining", "unknown"), proof: [report] };
}

/** One finding per failed join. */
function failedJoin(call, report, events) {
  const { why, proof } = joinCause(call.rows, report, events);
  return [finding("failed_join", report.participant, report.time, report.time, "could not join", why, proof)];
}

/** One finding per audio track the viewer could not hear, named by how far the receive got. */
function stuckAudio(_call, report, events) {
  return events
    .filter((event) => event.event === "audio_receive_stuck" && ["microphone", "screen_audio"].includes(event.source))
    .map((stuck) => {
      // play() refused with NotAllowedError is the browser's autoplay policy: the track plays after the viewer's next click on the page.
      const autoplay = stuck.play_result === "NotAllowedError";
      const [stop, side] = autoplay
        ? [`the browser blocked playback until the viewer clicks the page (play() refused with NotAllowedError, receive state ${stuck.receive_state ?? "not logged"})`, "client"]
        : (RECEIVE_STOPS[stuck.receive_state] ?? [`the furthest receive state was ${stuck.receive_state ?? "not logged"}`, "unknown"]);
      const detail = [stuck.media_error_kind && stuck.media_error_kind !== "unknown" ? `error ${stuck.media_error_kind}` : undefined, stuck.media_error_step ? `at ${stuck.media_error_step}` : undefined].filter(Boolean).join(" ");
      return finding(autoplay ? "autoplay_blocked" : "audio_stuck", report.participant, report.time, report.time, `could not hear the ${stuck.source.replace("_", " ")} for ${seconds(stuck.duration_ms ?? 0)} s`, cause(`${stop}${detail ? ` (${detail})` : ""}`, "receiving", side), [report]);
    });
}

function projectionMismatch(_call, report) {
  const why = cause("the client reports a publication that is on while its projection is off; the report does not say which side is wrong", "publishing", "unknown");
  return [finding("projection_mismatch", report.participant, report.time, report.time, "reported its published media projected off", why, [report])];
}

function lostConnection(_call, report, events) {
  const failed = events.findLast((event) => event.outcome === "failed" || event.code || event.media_error_step);
  const side = MEDIA_STEP_SIDES[failed?.media_error_step] ?? "client";
  const last = `the client's last failure was ${failed?.code ?? failed?.media_error_kind ?? "not logged"}${failed?.media_error_step ? ` at ${failed.media_error_step}` : ""}`;
  const experience = reportOf(report).trigger === "recovery_exhausted" || attr(report, "type") === "recovery_exhausted" ? "ran out of attempts to recover its connection" : "lost its connection";
  return [finding("connection_lost", report.participant, report.time, report.time, experience, cause(last, "reconnecting", side), [report])];
}

/** A chat message that did not send, with what the call and Sync were doing and how big it was: the client never logs its text. */
function failedChatSend(_call, row) {
  if (attr(row, "outcome") !== "failed") return [];
  const files = number(row, "attachment_count") ? ` with ${number(row, "attachment_count")} attachment(s) of ${Math.round((number(row, "attachment_bytes") ?? 0) / 1024)} KiB` : "";
  const queued = attr(row, "send_path") === "queued" ? " after it waited offline" : "";
  const why = cause(
    `the send failed with ${attr(row, "send_failure") ?? attr(row, "code") ?? "a code not logged"}${queued} while the call was ${attr(row, "state") ?? "in a state not logged"} and Sync was ${attr(row, "phase") ?? "unbound"}`,
    "chat",
    attr(row, "phase") === "live" ? "Sync" : "client",
  );
  return [finding("chat_send_failed", row.participant, row.time, row.time, `could not send a chat message${files}`, why, [row])];
}

/** What each refusal of an annotation command means for the person drawing. */
const ANNOTATION_FAILURES = {
  capacity: "Sync refused it: the page or share holds as many marks as it can",
  rate_limited: "Sync refused it: too many marks from this person in a short time",
  stale_fence: "Sync refused it: the page was cleared or changed under the mark",
  stale_layer: "Sync refused it: the page or share was turned or replaced under the mark",
  forbidden: "Sync refused it: this person may not draw there",
  paused: "Sync refused it: drawing was paused",
  not_active: "Sync refused it: the call, file or share was no longer active",
  invalid_target: "Sync refused it: its page or time was out of range, as from a device clock over 30 s fast or 5 min slow",
  invalid_state: "Sync refused it as invalid",
  operation_id_conflict: "Sync refused it: its id was already used",
  delivery_unknown: "Sync never confirmed it within 10 s",
  unavailable: "there was no annotation connection to send it on",
};

/** An annotation mark or action that did not apply, so "The mark could not be applied." has a cause in the evidence. */
function failedAnnotation(_call, row) {
  const failure = attr(row, "annotation_failure");
  const command = attr(row, "annotation_command");
  const what = command === "commit" ? "a mark" : `a ${command ?? "command"}`;
  const where = attr(row, "annotation_surface") === "document" ? "a shared file" : "a screen share";
  const why = cause(
    `${ANNOTATION_FAILURES[failure] ?? `it failed with ${failure ?? "a reason not logged"}`} (${failure ?? "not logged"}) while the call was ${attr(row, "state") ?? "in a state not logged"} and Sync was ${attr(row, "phase") ?? "unbound"}`,
    "annotation",
    failure === "delivery_unknown" || failure === "unavailable" ? (attr(row, "phase") === "live" ? "Sync" : "client") : "Sync",
  );
  return [finding("annotation_failed", row.participant, row.time, row.time, `${what} on ${where} was not applied`, why, [row])];
}

/** What a connection report says went wrong, by its trigger. */
const REPORT_RULES = { join_failed: failedJoin, audio_receive_stuck: stuckAudio, media_projection_mismatch: projectionMismatch, connection_lost: lostConnection, recovery_exhausted: lostConnection };

/** What the client itself reported: join failures, lost connections, audio it could not hear. */
export function clientReports(call) {
  return [...connectionReports(call), ...telemetryReports(call)];
}

/** Rows of an API from before client telemetry: one row holds a whole report. */
function connectionReports(call) {
  return call.rows
    .filter((row) => row.event === "sdk.connection_report")
    .flatMap((report) => {
      const { trigger, events } = reportOf(report);
      return (REPORT_RULES[trigger] ?? (() => []))(call, report, events);
    });
}

const EVENT_FIELDS = ["outcome", "step", "code", "state", "source", "receive_state", "play_result", "duration_ms", "media_error_kind", "media_error_step"];
const eventOf = (row) => ({ event: attr(row, "type"), ...Object.fromEntries(EVENT_FIELDS.map((name) => [name, attr(row, name)]).filter(([, value]) => value !== undefined)) });

/** The failed join steps of the client session before a terminal failure, latest first: the latest one names the cause. */
function failedJoinSteps(call, terminal) {
  const before = number(terminal, "elapsed_ms");
  return call.rows
    .filter((row) => row.event === "sdk.telemetry" && attr(row, "type") === "space_join_span" && row.participant === terminal.participant && attr(row, "client_session_id") === attr(terminal, "client_session_id") && number(row, "elapsed_ms") <= before)
    .sort((a, b) => number(b, "elapsed_ms") - number(a, "elapsed_ms"))
    .map(eventOf);
}

/** One telemetry row is one client event. A failed join is its terminal `connection_failed`, with the join steps that failed before it naming the cause. */
const EVENT_RULES = {
  connection_failed: (call, row, [event]) => (event.state === "joining" ? failedJoin(call, row, failedJoinSteps(call, row)) : lostConnection(call, row, [event])),
  recovery_exhausted: lostConnection,
  audio_receive_stuck: stuckAudio,
  media_projection_mismatch: projectionMismatch,
  chat_send: failedChatSend,
  annotation_failed: failedAnnotation,
};

/** An SDK from before client telemetry replays earlier events in every report, so a row counts only when its report was sent for that kind of event. */
const LEGACY_TRIGGER_TYPES = {
  join_failed: ["connection_failed"],
  connection_lost: ["connection_failed", "recovery_exhausted"],
  recovery_exhausted: ["connection_failed", "recovery_exhausted"],
  audio_receive_stuck: ["audio_receive_stuck"],
  media_projection_mismatch: ["media_projection_mismatch"],
};

function telemetryReports(call) {
  return call.rows
    .filter((row) => row.event === "sdk.telemetry")
    .flatMap((row) => {
      const type = attr(row, "type");
      if (attr(row, "legacy_route") && !LEGACY_TRIGGER_TYPES[attr(row, "trigger")]?.includes(type)) return [];
      return (EVENT_RULES[type] ?? (() => []))(call, row, [eventOf(row)]);
    });
}
