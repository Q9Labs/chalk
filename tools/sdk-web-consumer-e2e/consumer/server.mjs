import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";
import { createChatFileRoutes } from "./chat-files.mjs";

const tenantAPIKey = process.env.CHALK_API_KEY;
if (!tenantAPIKey || !/^chalk_sk_[^.]+\.[A-Za-z0-9_-]+$/u.test(tenantAPIKey)) throw new TypeError("A canonical CHALK_API_KEY is required by the fixture backend");

const syncServer = new WebSocketServer({ noServer: true });
const mediaServer = new WebSocketServer({ noServer: true });
const syncSockets = new Map();
const mediaSockets = new Map();
const participants = new Map();
const publications = new Map();
// Deliberately independent authorities: SFU success must not imply Sync delivery.
const projectedPublications = new Map();
const faults = new Map();
const chatMessages = [];
const connectionIds = new Map();
const metrics = { accessRequests: 0, syncConnections: 0, mediaConnections: 0, accessReasons: [], mediaReplacements: 0 };
const socketServers = new Map([
  ["/sync", { audience: "chalk-sync", server: syncServer }],
  ["/media", { audience: "chalk-media", server: mediaServer }],
]);
const mediaMessageHandlers = new Map([
  ["signal", relaySignal],
  ["publications", updatePublications],
]);
const roleCapabilities = {
  owner: ["publishAudio", "publishVideo", "publishScreen", "subscribe", "sendChat", "sendReaction", "requestMediaOthers", "removeParticipant"],
  collaborator: ["publishAudio", "publishVideo", "publishScreen", "subscribe", "sendChat", "sendReaction"],
  observer: ["subscribe"],
};
const syncOperationHandlers = new Map([
  ["participant_leave", leaveParticipant],
  ["remove_participant", removeParticipant],
]);
const syncMessageHandlers = new Map([
  ["collaboration", handleCollaborationMessage],
  ["directed_request", handleDirectedRequestMessage],
  ["command", handleCommandMessage],
]);
let revision = 0;
let chatSequence = 0;

const httpRoutes = new Map([
  ...createChatFileRoutes({ readJSON, sendJSON, send }),
  ["GET /", serveHTML],
  ["GET /bundle.js", serveBundle],
  ["GET /bundle.css", serveStyles],
  ["GET /test/login", logIn],
  ["POST /api/chalk/access", issueAccess],
  ["GET /test/state", serveState],
  ["POST /test/force-sync", forceSyncFailure],
  ["POST /test/force-media", forceMediaFailure],
  ["POST /test/fault", configureFault],
  ["GET /test/media-recovery", mediaRecoveryStatus],
]);

const server = createServer((request, response) => void dispatchHTTP(request, response));

server.on("upgrade", handleUpgrade);

async function dispatchHTTP(request, response) {
  const url = new URL(request.url, "http://localhost");
  const episodeStatus = /^\/v1\/tenants\/fixture-tenant\/spaces\/fixture-space\/episodes\/fixture-episode\/participants\/([a-z]+)\/episode-status$/u.exec(url.pathname);
  if (request.method === "GET" && episodeStatus) return serveEpisodeStatus(request, response, episodeStatus[1]);
  const handler = httpRoutes.get(`${request.method} ${url.pathname}`);
  if (!handler) return sendJSON(response, 404, { error: "not_found" });
  await handler(request, response, url);
}

function serveEpisodeStatus(request, response, participantId) {
  const credential = tokenForAudience(request.headers.authorization?.replace(/^Bearer /u, ""), "chalk-media");
  if (!credential || credential.sub !== participantId) return sendJSON(response, 401, { error: "access_denied" });
  // Provider rejection does not end the Episode. Let the production lifecycle
  // confirm that authority before reporting terminal media access rejection.
  return sendJSON(response, 200, { status: "active" });
}

function serveHTML(_request, response) {
  send(response, 200, html(), "text/html; charset=utf-8");
}

async function serveBundle(_request, response) {
  send(response, 200, await readFile(resolve("dist/bundle.js")), "text/javascript; charset=utf-8");
}

async function serveStyles(_request, response) {
  send(response, 200, await readFile(resolve("dist/bundle.css")), "text/css; charset=utf-8");
}

function logIn(_request, response, url) {
  const user = url.searchParams.get("user");
  if (!user || !/^[a-z]+$/u.test(user)) return sendJSON(response, 400, { error: "invalid_user" });
  response.writeHead(302, { location: "/", "set-cookie": `chalk_fixture_user=${user}; HttpOnly; SameSite=Strict; Path=/` });
  response.end();
}

function serveState(_request, response) {
  sendJSON(response, 200, publicState());
}

function forceSyncFailure(_request, response, url) {
  forceSocket(response, syncSockets, url.searchParams.get("participant"), "close");
}

function forceMediaFailure(_request, response, url) {
  forceSocket(response, mediaSockets, url.searchParams.get("participant"), "message");
}

function projectParticipant(participant) {
  for (const [key, publication] of publications) if (publication.participantId === participant) projectedPublications.set(key, publication);
}

function faultStatus(fault) {
  return fault?.until > Date.now() ? (fault.status ?? 503) : 200;
}

async function waitForHeldFault(fault) {
  if (fault?.hold && fault.until > Date.now()) await new Promise((resolve) => setTimeout(resolve, fault.until - Date.now()));
}

async function configureFault(request, response) {
  const fault = await readJSON(request);
  if (typeof fault.participant !== "string") return sendJSON(response, 400, { error: "participant_required" });
  faults.set(fault.participant, { ...fault, until: Date.now() + (fault.durationMs ?? 0) });
  if (fault.clear) {
    faults.delete(fault.participant);
    projectParticipant(fault.participant);
    broadcastState();
  }
  return sendJSON(response, 200, { accepted: true });
}

async function mediaRecoveryStatus(_request, response, url) {
  const fault = faults.get(url.searchParams.get("participant"));
  await waitForHeldFault(fault);
  const status = faultStatus(fault);
  return sendJSON(response, status, { status });
}

function handleUpgrade(request, socket, head) {
  const url = new URL(request.url ?? "/", "http://localhost");
  const selected = socketServers.get(url.pathname);
  if (!selected) return socket.destroy();
  const token = tokenForAudience(url.searchParams.get("token"), selected.audience);
  if (!token) return socket.destroy();
  // The SFU only accepts the participant's current connection; a superseded tab cannot take media back.
  if (selected.server === mediaServer && url.searchParams.get("connection") !== connectionIds.get(token.sub)) return socket.destroy();
  selected.server.handleUpgrade(request, socket, head, (webSocket) => selected.server.emit("connection", webSocket, request, token));
}

function tokenForAudience(value, audience) {
  const payload = tokenPayload(value);
  if (!payload) return null;
  return payload.aud === audience ? payload : null;
}

syncServer.on("connection", (socket, _request, token) => {
  metrics.syncConnections += 1;
  replaceSocket(syncSockets, token.sub, socket);
  if (!participants.has(token.sub)) {
    participants.set(token.sub, participant(token.sub));
    revision += 1;
  }
  broadcastState();
  socket.on("message", (data) => handleSyncCommand(socket, token.sub, JSON.parse(String(data))));
  socket.on("close", () => {
    if (syncSockets.get(token.sub) === socket) syncSockets.delete(token.sub);
  });
});

mediaServer.on("connection", (socket, _request, token) => {
  metrics.mediaConnections += 1;
  // A replaced connection leaves before the new one joins, so observers never reuse its PeerConnection.
  if (replaceSocket(mediaSockets, token.sub, socket)) broadcastPeers([token.sub]);
  broadcastPeers();
  socket.on("message", (data) => handleMediaMessage(token.sub, JSON.parse(String(data))));
  socket.on("close", () => {
    if (mediaSockets.get(token.sub) !== socket) return;
    mediaSockets.delete(token.sub);
    clearPublications(token.sub);
    broadcastPeers();
    broadcastState();
  });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new TypeError("Fixture server did not bind a TCP port");
  process.stdout.write(`${JSON.stringify({ type: "listening", url: `http://localhost:${address.port}` })}\n`);
});

async function issueAccess(request, response, url) {
  metrics.accessRequests += 1;
  const user = accessUser(request, url);
  if (!canIssueAccess(user)) return sendJSON(response, 403, { error: "access_denied" });
  const body = await readJSON(request);
  // Like the API, a conditional media replacement from a tab whose connection was taken over is terminal.
  if (body.replaceMediaConnection && typeof body.expectedMediaConnectionId === "string" && body.expectedMediaConnectionId !== connectionIds.get(user))
    return sendJSON(response, 409, { error: { code: "participant.connection_superseded", message: "Participant media connection has been superseded" } });
  return sendJSON(response, 200, accessGrant(user, body));
}

function accessGrant(user, body) {
  const { connectionId, expiresAt } = recordAccessRequest(user, body);
  return {
    subject: { tenant_id: "fixture-tenant", space_id: "fixture-space", episode_id: "fixture-episode", participant_id: user, participant_generation: 1 },
    sync: { token: token("chalk-sync", user), expires_at: expiresAt },
    media: { token: token("chalk-media", user), expires_at: expiresAt, provider: "chalk_sfu", client_payload: { connectionId, iceServers: [], episodeRef: "episode-1", capabilities: {} } },
  };
}

function accessUser(request, url) {
  const fixtureUser = url.searchParams.get("fixtureUser");
  if (fixtureUser !== null) return fixtureUser;
  return cookie(request.headers.cookie ?? "", "chalk_fixture_user");
}

function recordAccessRequest(user, body) {
  const reason = accessReason(body);
  const connectionId = mediaConnectionId(user, reason);
  metrics.accessReasons.push(reason);
  metrics.mediaReplacements += Number(reason === "retry");
  connectionIds.set(user, connectionId);
  return { connectionId, expiresAt: accessExpiration(reason) };
}

function canIssueAccess(user) {
  return Boolean(user) && user !== "denied";
}

function accessReason(body) {
  return typeof body.reason === "string" ? body.reason : "join";
}

function mediaConnectionId(user, reason) {
  // An explicit join takes the seat over, so it supersedes any earlier tab's media connection.
  return (reason === "refresh" && connectionIds.get(user)) || newConnectionId(user);
}

function newConnectionId(user) {
  return `${user}-connection-${crypto.randomUUID()}`;
}

function accessExpiration(reason) {
  // The SDK refreshes 60 seconds before expiry. Start just outside that
  // window so join can finish before a genuine scheduled refresh is due.
  const lifetime = reason === "join" ? 61_300 : 300_000;
  return new Date(Date.now() + lifetime).toISOString();
}

function handleSyncCommand(socket, actor, message) {
  syncMessageHandlers.get(message.type)?.(socket, actor, message);
}

function handleCollaborationMessage(socket, actor, message) {
  if (typeof message.id !== "string") return;
  handleCollaboration(socket, actor, message);
}

function handleDirectedRequestMessage(socket, actor, message) {
  if (typeof message.id !== "string") return;
  handleDirectedRequest(socket, actor, message);
}

function rejectsEnable(fault, message) {
  return fault.projection === "reject" && message.name.startsWith("set_");
}

function dispatchCommand(socket, actor, message) {
  const handler = syncOperationHandlers.get(message.name) ?? acknowledgeCommand;
  handler(socket, actor, message);
}

function handleEnableFault(socket, actor, message) {
  const fault = faults.get(actor) ?? {};
  if (fault.syncReconnect) {
    faults.set(actor, { ...fault, syncReconnect: false });
    socket.close(4101, "fixture_sync_reconnect_during_unmute");
    return true;
  }
  if (rejectsEnable(fault, message)) {
    socket.send(JSON.stringify({ type: "ack", id: message.id, error: "media_update_rejected" }));
    return true;
  }
  return false;
}

function isEnableCommand(message) {
  return message.payload?.enabled === true;
}

function handleCommandMessage(socket, actor, message) {
  if (typeof message.id !== "string") return;
  if (isEnableCommand(message) && handleEnableFault(socket, actor, message)) return;
  dispatchCommand(socket, actor, message);
}

function handleDirectedRequest(socket, actor, message) {
  const target = syncSockets.get(message.target_participant_id ?? message.participantId);
  if (!target || target.readyState !== target.OPEN) {
    socket.send(JSON.stringify({ type: "directed_request_result", id: message.id, result: { type: "directed_request_result", request_id: message.id, result: "target_unavailable" } }));
    return;
  }
  target.send(
    JSON.stringify({
      type: "directed_request",
      request: {
        type: "directed_request",
        request_id: message.id,
        name: message.name,
        actor_participant_id: actor,
        expires_at_ms: Date.now() + 30_000,
      },
    }),
  );
  socket.send(JSON.stringify({ type: "directed_request_result", id: message.id, result: { type: "directed_request_result", request_id: message.id, result: "delivered" } }));
}

function handleCollaboration(socket, actor, message) {
  if (message.name === "send_reaction") return sendReaction(socket, actor, message);
  if (message.name === "send_chat") return sendChat(socket, actor, message);
  if (message.name === "read_chat_page") return readChatPage(socket, message);
}

function sendReaction(socket, actor, request) {
  const occurredAt = new Date().toISOString();
  const reaction = {
    eventId: crypto.randomUUID(),
    participantId: actor,
    displayName: actor,
    reaction: request.payload?.reaction,
    occurredAt,
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
  };
  broadcastSync({ type: "collaboration_event", event: { type: "reaction", reaction } });
  socket.send(JSON.stringify({ type: "collaboration_result", id: request.id, reaction }));
}

function sendChat(socket, actor, request) {
  chatSequence += 1;
  const message = {
    messageId: crypto.randomUUID(),
    clientMessageId: String(request.payload?.clientMessageId),
    sequence: String(chatSequence),
    participantId: actor,
    displayName: actor,
    text: String(request.payload?.text),
    attachments: request.payload.attachments,
    createdAt: new Date().toISOString(),
  };
  chatMessages.push(message);
  broadcastSync({ type: "collaboration_event", event: { type: "chat_message", message } });
  socket.send(JSON.stringify({ type: "collaboration_result", id: request.id, message }));
}

function readChatPage(socket, request) {
  const payload = isObject(request.payload) ? request.payload : {};
  const afterSequence = numericValue(payload.afterSequence, 0);
  const beforeSequence = numericValue(payload.beforeSequence, Number.POSITIVE_INFINITY);
  const limit = numericValue(payload.limit, 100);
  const messages = chatMessages.filter((message) => isWithinChatPage(message, afterSequence, beforeSequence)).slice(-limit);
  socket.send(JSON.stringify({ type: "collaboration_result", id: request.id, messages }));
}

function numericValue(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return Number(value);
}

function isWithinChatPage(message, afterSequence, beforeSequence) {
  const sequence = Number(message.sequence);
  if (sequence <= afterSequence) return false;
  return sequence < beforeSequence;
}

function leaveParticipant(socket, actor, message) {
  socket.send(JSON.stringify({ type: "ack", id: message.id }));
  participants.delete(actor);
  clearPublications(actor);
  revision += 1;
  broadcastState();
  broadcastPeers();
}

function removeParticipant(socket, actor, message) {
  const target = removedParticipantID(message);
  if (target !== null) removeParticipantState(target);
  acknowledgeCommand(socket, actor, message);
}

function removedParticipantID(message) {
  const payload = message.payload;
  if (!payload) return null;
  for (const candidate of [payload.participant_id, payload.participantId]) {
    if (typeof candidate === "string") return candidate;
  }
  return null;
}

function removeParticipantState(target) {
  participants.delete(target);
  clearPublications(target);
  revision += 1;
  broadcastState();
}

function acknowledgeCommand(socket, _actor, message) {
  socket.send(JSON.stringify({ type: "ack", id: message.id }));
}

function handleMediaMessage(actor, message) {
  mediaMessageHandlers.get(message.type)?.(actor, message);
}

function relaySignal(actor, message) {
  if (typeof message.to !== "string") return;
  const target = mediaSockets.get(message.to);
  if (target && target.readyState === target.OPEN) target.send(JSON.stringify({ type: "signal", from: actor, description: message.description, candidate: message.candidate, mids: message.mids }));
}

function updatePublications(actor, message) {
  if (!Array.isArray(message.publications)) return;
  clearPublications(actor, { projected: !faults.get(actor)?.projection });
  for (const item of message.publications) updatePublication(actor, item);
  revision += 1;
  broadcastState();
}

function updatePublication(actor, item) {
  if (!isActorPublication(actor, item)) return;
  const key = `${actor}:${item.source}`;
  const publication = { participantId: actor, source: item.source, enabled: item.enabled === true, publicationId: item.enabled ? String(item.publicationId) : null };
  publications.set(key, publication);
  projectPublication(key, publication, faults.get(actor) ?? {});
}

function projectPublication(key, publication, fault) {
  if (!fault.projection) projectedPublications.set(key, publication);
  if (fault.projection === "delay")
    setTimeout(() => {
      // Do not deliver a stale publication over a newer user revision.
      if (publications.get(key) === publication) projectedPublications.set(key, publication);
      broadcastState();
    }, fault.durationMs);
}

function isActorPublication(actor, item) {
  if (!item) return false;
  if (item.participantId !== actor) return false;
  return ["microphone", "camera", "screen"].includes(item.source);
}

function broadcastState() {
  for (const [collection, items] of [
    [syncSockets, projectedPublications],
    [mediaSockets, publications],
  ]) {
    const message = JSON.stringify({ type: "state", state: { ...spaceState(), publications: [...items.values()] } });
    for (const socket of collection.values()) if (socket.readyState === socket.OPEN) socket.send(message);
  }
}

function broadcastSync(message) {
  const encoded = JSON.stringify(message);
  for (const socket of syncSockets.values()) if (socket.readyState === socket.OPEN) socket.send(encoded);
}

function broadcastPeers(leaving = []) {
  const message = JSON.stringify({ type: "peers", participants: [...mediaSockets.keys()].filter((id) => !leaving.includes(id)).sort() });
  for (const socket of mediaSockets.values()) if (socket.readyState === socket.OPEN) socket.send(message);
}

function spaceState() {
  return { revision, participants: [...participants.values()].sort((a, b) => a.participantId.localeCompare(b.participantId)), publications: [...publications.values()] };
}

function publicState() {
  return {
    metrics: { ...metrics },
    activeParticipants: [...participants.keys()],
    sockets: { sync: syncSockets.size, media: mediaSockets.size },
    publications: [...publications.values()],
    tenantCredentialExposed: false,
  };
}

function participant(id) {
  const role = id === "alice" ? "owner" : "collaborator";
  return { participantId: id, displayName: id, handRaised: false, admissionRevision: 1, role, eligibleRoles: ["owner", "collaborator", "observer"], capabilities: [...roleCapabilities[role]] };
}

function forceSocket(response, collection, participantId, operation) {
  const socket = participantId ? collection.get(participantId) : null;
  if (!socket) return sendJSON(response, 404, { error: "participant_not_connected" });
  if (operation === "close") socket.close(4101, "fixture_forced_sync_failure");
  else socket.send(JSON.stringify({ type: "force_failure" }));
  return sendJSON(response, 202, { accepted: true });
}

function replaceSocket(collection, participantId, socket) {
  const previous = collection.get(participantId);
  previous?.close(4000, "fixture_replaced");
  collection.set(participantId, socket);
  return Boolean(previous);
}

function deleteParticipantPublications(items, participantId) {
  for (const key of items.keys()) if (key.startsWith(`${participantId}:`)) items.delete(key);
}

function clearPublications(participantId, { projected = true } = {}) {
  deleteParticipantPublications(publications, participantId);
  if (projected) deleteParticipantPublications(projectedPublications, participantId);
}

function token(audience, subject) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ aud: audience, sub: subject })}.fixture`;
}

function tokenPayload(value) {
  try {
    const payload = JSON.parse(Buffer.from(String(value).split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload?.aud === "string" && typeof payload.sub === "string" ? payload : null;
  } catch {
    return null;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object";
}

function cookie(header, name) {
  return (
    header
      .split(";")
      .map((item) => item.trim().split("="))
      .find(([key]) => key === name)?.[1] ?? null
  );
}

async function readJSON(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function sendJSON(response, status, body) {
  return send(response, status, JSON.stringify(body), "application/json; charset=utf-8");
}

function send(response, status, body, contentType) {
  response.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
}

function html() {
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Packed Chalk consumer</title><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>';
}

function shutdown() {
  for (const socket of [...syncSockets.values(), ...mediaSockets.values()]) socket.close();
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
