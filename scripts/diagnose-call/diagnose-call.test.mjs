import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseRows } from "./index.mjs";
import { EPISODE, at, fixture, hashOf, neverConnectedCall, scenarios } from "./scenarios.mjs";
import { normalizeRow, participantHash } from "./rows.mjs";

const normalized = (rows) => rows.map((row) => normalizeRow(row));
const diagnose = (rows, gaps = []) => diagnoseRows(EPISODE, normalized(rows), gaps);

test("a never_connected session is named with what the node saw, the side it cannot prove, and the rows that prove it", () => {
  const result = diagnose(neverConnectedCall());
  const finding = result.findings.find((candidate) => candidate.kind === "never_connected");
  assert.equal(finding.participant, hashOf.viewer);
  assert.equal(finding.stage, "connecting");
  assert.equal(finding.side, "unknown");
  assert.match(finding.cause, /ICE checking but never a connected path/u);
  assert.match(finding.cause, /do not say which end blocked it/u);
  assert.ok(finding.proof.ids.length >= 2 && finding.proof.ids.every((id) => /^fx-\d{4}$/u.test(id)));
  assert.match(result.verdict, /had no media path.*failing stage: connecting, side: unknown/u);
  assert.doesNotMatch(result.verdict, /No bad call/u);
});

test("an Episode no row reaches is not a good call, and a call with a missing source is not either", () => {
  const empty = diagnose([]);
  assert.match(empty.verdict, /^Not enough evidence: no row reached this Episode/u);
  const partial = diagnose(scenarios["missing sources"]());
  assert.match(partial.verdict, /^Not enough evidence.*Missing sources: API, SFU node, Sync, database\./u);
  assert.doesNotMatch(partial.verdict, /No bad call/u);
});

test("a call with every source and flowing media is a clean call, and a lease revoked as the Participant leaves is not a cause", () => {
  const result = diagnose(scenarios["clean call"]());
  assert.deepEqual(result.findings, []);
  assert.deepEqual(
    result.gaps.filter((gap) => gap.blocks),
    [],
  );
  assert.match(result.verdict, /^No bad call found by the rules in the rows of every source/u);
});

const ghost = "participant-ghost";
const ghostRows = (f, seat = {}) => {
  const closed = f.node(362, "sfu.session.closed", "viewer", "conn-ghost", { cause: "never_connected", lifetime_ms: 60_000, publications: 0, subscriptions: 0 });
  closed.attributes.participant_id = ghost;
  return [
    ...f.cast(),
    ...f.flow(),
    ...f.healthyViewing(),
    ...f.nodeStart(),
    f.db(302, "db.participant", "participants:ghost001", { participant_id: ghost, role: "viewer", status: "left", generation: 1, joined_at: null, left_at: at(422), last_left_reason: "expired", connection_id: "conn-ghost", ...seat }),
    closed,
    f.db(422, "db.journey_event", "journey:ghost001", { journey_name: "participant.connection_expired", journey_id: "journey-ghost", trace_id: "trace-ghost", participant_id_hash: participantHash(ghost), expiry_path: "lease_sweep", last_seen_age_ms: 120_000 }),
  ];
};
const kindsOf = (result) => result.findings.filter((candidate) => candidate.participant === participantHash(ghost)).map((candidate) => candidate.kind);

test("a seat that opened right after a Leave and never joined is a likely ghost seat, not a session that never connected", () => {
  const result = diagnose(ghostRows(fixture()));
  const found = result.findings.filter((candidate) => candidate.participant === participantHash(ghost));
  assert.deepEqual(
    found.map((candidate) => candidate.kind),
    ["ghost_seat"],
  );
  assert.match(found[0].experience, /^likely a ghost seat after a Leave: it opened 2 s after \w+'s Leave at \d\d:\d\d:\d\d .* and never joined/u);
  assert.equal(found[0].side, "client");
  assert.equal(found[0].proof.ids.length, 2);
});

test("a seat still joining right after a Leave is not a ghost seat, and one no browser ever sent telemetry for never arrived", () => {
  const f = fixture();
  const result = diagnose([...f.cast(), ...f.flow(), ...f.healthyViewing(), ...f.nodeStart(), f.db(302, "db.participant", "participants:ghost001", { participant_id: ghost, role: "viewer", status: "joining", generation: 1, joined_at: null, left_at: null })]);
  assert.deepEqual(kindsOf(result), ["never_arrived"]);
});

test("a ghost seat that an admission retry reopened keeps its connection failures, which the row cannot tell apart", () => {
  const result = diagnose(ghostRows(fixture(), { generation: 2 }));
  assert.deepEqual(kindsOf(result).sort(), ["connection_expired", "ghost_seat", "never_connected"]);
});

test("a denied or expired admission is no Leave, so a seat opened right after it is not a ghost seat", () => {
  const f = fixture();
  const denied = (time, id) => f.db(time, "db.participant", `participants:${id}`, { participant_id: `participant-${id}`, role: "viewer", status: "left", generation: 1, joined_at: null, left_at: at(time + 1), last_left_reason: "left" });
  const result = diagnose([...f.cast(), ...f.flow(), ...f.healthyViewing(), ...f.nodeStart(), denied(100, "denied01"), denied(103, "denied02")]);
  assert.deepEqual(
    result.findings.filter((candidate) => candidate.kind === "ghost_seat"),
    [],
  );
});

test("a seat whose presence expired did not Leave, so a seat opened right after it is not a ghost seat", () => {
  const f = fixture();
  const dropped = "participant-dropped";
  const result = diagnose([
    ...f.cast(),
    ...f.flow(),
    ...f.healthyViewing(),
    ...f.nodeStart(),
    f.db(-1, "db.participant", "participants:drop0001", { participant_id: dropped, role: "viewer", status: "left", generation: 1, joined_at: at(0), left_at: at(200), last_left_reason: "left" }),
    f.db(200, "db.journey_event", "journey:drop0001", { journey_name: "participant.connection_expired", journey_id: "journey-drop", trace_id: "trace-drop", participant_id_hash: participantHash(dropped), expiry_path: "lease_sweep", last_seen_age_ms: 60_000 }),
    f.db(202, "db.participant", "participants:late0001", { participant_id: "participant-late", role: "viewer", status: "left", generation: 1, joined_at: null, left_at: at(320), last_left_reason: "left" }),
  ]);
  assert.deepEqual(
    result.findings.filter((candidate) => candidate.kind === "ghost_seat"),
    [],
  );
});

test("a guest the host denied or whose admission request expired right after a Leave is not a ghost seat", () => {
  for (const admission of ["denied", "expired"]) {
    const result = diagnose(ghostRows(fixture(), { admission }));
    assert.equal(kindsOf(result).includes("ghost_seat"), false, admission);
  }
});

test("a stuck receive whose play() the browser refused is named as an autoplay block on the client, not an unknown stop", async () => {
  const { fixture } = await import("./scenarios.mjs");
  const f = fixture();
  const row = (/** @type {string | undefined} */ play_result) => f.api(60, "sdk.telemetry", "viewer", { connection_id: "conn-view", type: "audio_receive_stuck", source: "microphone", receive_state: "announced", duration_ms: 11_000, ...(play_result ? { play_result } : {}) });
  const [blocked] = diagnose([...f.cast(), ...f.flow(), row("NotAllowedError")]).findings.filter((finding) => finding.kind === "autoplay_blocked");
  assert.equal(blocked.side, "client");
  assert.match(blocked.cause, /^the browser blocked playback until the viewer clicks the page \(play\(\) refused with NotAllowedError, receive state announced\)/u);
  const [plain] = diagnose([...f.cast(), ...f.flow(), row(undefined)]).findings.filter((finding) => finding.kind === "audio_stuck");
  assert.match(plain.cause, /^the track was announced but the client never asked for it/u);
});

test("a session names the device the client declared next to its browser and OS, so an iPad on iPadOS Safari is not read as a Mac", () => {
  const f = fixture("ipad");
  const ipad = f.stats("viewer", "conn-view", 0, 20, () => ({ client_family: "safari", client_os: "macos", client_device: "ipad" }));
  const result = diagnose([...neverConnectedCall(), ...ipad]);
  const finding = result.findings.find((candidate) => candidate.kind === "never_connected");
  assert.match(JSON.stringify(finding), /the client uploaded 2 stats samples for this connection \(safari macos ipad\)/u);
});

test("an annotation mark that was not applied is a finding that names Sync's refusal, the call's state and Sync's phase", async () => {
  const { fixture } = await import("./scenarios.mjs");
  const f = fixture();
  const failed = (annotation_failure, phase) => f.api(60, "sdk.telemetry", "viewer", { type: "annotation_failed", annotation_surface: "document", annotation_command: "commit", annotation_failure, state: "live", phase });
  const [full] = diagnose([...f.cast(), ...f.flow(), failed("capacity", "live")]).findings.filter((finding) => finding.kind === "annotation_failed");
  assert.equal(full.side, "Sync");
  assert.equal(full.experience, "a mark on a shared file was not applied");
  assert.match(full.cause, /^Sync refused it: the page or share holds as many marks as it can \(capacity\) while the call was live and Sync was live$/u);
  const [lost] = diagnose([...f.cast(), ...f.flow(), failed("delivery_unknown", "recovering")]).findings.filter((finding) => finding.kind === "annotation_failed");
  assert.equal(lost.side, "client");
  assert.match(lost.cause, /^Sync never confirmed it within 10 s \(delivery_unknown\) while the call was live and Sync was recovering$/u);
});

test("a chat message that failed to send is a finding with the call's state, Sync's phase and the attachment size, and a sent one is not", async () => {
  const { fixture } = await import("./scenarios.mjs");
  const f = fixture();
  const send = (outcome) =>
    f.api(60, "sdk.telemetry", "viewer", { type: "chat_send", op_id: "6f3f1d0c-8a2b-4c1e-9d3a-2b7e5f4a1c90", outcome, code: outcome === "failed" ? "invalid_state" : undefined, state: "reconnecting", phase: "recovering", send_path: "direct", attachment_count: 2, attachment_bytes: 3_145_728 });
  const [failed] = diagnose([...f.cast(), ...f.flow(), send("failed")]).findings.filter((finding) => finding.kind === "chat_send_failed");
  assert.equal(failed.side, "client");
  assert.equal(failed.experience, "could not send a chat message with 2 attachment(s) of 3072 KiB");
  assert.match(failed.cause, /^the send failed with invalid_state while the call was reconnecting and Sync was recovering$/u);
  assert.equal(
    diagnose([...f.cast(), ...f.flow(), send("succeeded")]).findings.some((finding) => finding.kind === "chat_send_failed"),
    false,
  );
});
