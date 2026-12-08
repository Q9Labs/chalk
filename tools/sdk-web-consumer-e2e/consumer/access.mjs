// The fixture's access endpoint. Like the API, it is the authority on each participant's current media connection.
export function createAccess(metrics) {
  const connectionIds = new Map();

  function superseded(user, body) {
    // A conditional media replacement from a tab whose connection was taken over is terminal.
    return Boolean(body.replaceMediaConnection) && typeof body.expectedMediaConnectionId === "string" && body.expectedMediaConnectionId !== connectionIds.get(user);
  }

  function grant(user, body) {
    const reason = typeof body.reason === "string" ? body.reason : "join";
    // An explicit join takes the seat over, so it supersedes any earlier tab's media connection.
    const connectionId = (reason === "refresh" && connectionIds.get(user)) || `${user}-connection-${crypto.randomUUID()}`;
    metrics.accessReasons.push(reason);
    metrics.mediaReplacements += Number(reason === "retry");
    connectionIds.set(user, connectionId);
    const expiresAt = accessExpiration(reason);
    return {
      subject: { tenant_id: "fixture-tenant", space_id: "fixture-space", episode_id: "fixture-episode", participant_id: user, participant_generation: 1 },
      sync: { token: token("chalk-sync", user), expires_at: expiresAt },
      media: { token: token("chalk-media", user), expires_at: expiresAt, provider: "chalk_sfu", client_payload: { connectionId, iceServers: [], episodeRef: "episode-1", capabilities: {} } },
    };
  }

  return {
    currentConnection: (user) => connectionIds.get(user),
    issue(user, body) {
      if (!user || user === "denied") return { status: 403, body: { error: "access_denied" } };
      if (superseded(user, body)) return { status: 409, body: { error: { code: "participant.connection_superseded", message: "Participant media connection has been superseded" } } };
      return { status: 200, body: grant(user, body) };
    },
  };
}

function accessExpiration(reason) {
  // The SDK refreshes 60 seconds before expiry. Start just outside that
  // window so join can finish before a genuine scheduled refresh is due.
  const lifetime = reason === "join" ? 61_300 : 300_000;
  return new Date(Date.now() + lifetime).toISOString();
}

function token(audience, subject) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ aud: audience, sub: subject })}.fixture`;
}
