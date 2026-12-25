# Sync

Sync is the real-time authority between clients and Postgres. Protocol constants, migration names, limits, commands and generated bindings live in code and contracts; this file keeps the architectural rules and operational judgment.

## Durable authority

Postgres is the sole durable authority. Redis is not in Sync's correctness path. Local coordinators, queues, presence and SDK replicas are disposable reconstructions of durable truth.

A durable mutation is a bounded admission followed by one transaction that writes the state change, its receipt, notifications and any derived outbox work together. The socket queue is delivery, not authority. If the transaction does not commit, the action did not happen; if it commits, reconnecting clients must be able to reconstruct it.

Chat, whiteboard, presence and retention open their own short transactions rather than sharing the Episode transaction. That keeps hot interactive paths independent, but each feature still owns a clear transaction boundary.

Explicit leave is one authority transaction: departure, revocation, event, receipt, webhook outbox and cleanup operation commit together. Socket loss is presence evidence and may start a grace period; it is not a durable lifecycle decision by itself.

## Leases, recovery and cursors

Presence expiry pauses while no lease-aware Sync is connected. That is deliberate: an old or partially deployed fleet must not turn its own inability to renew leases into mass departure. A session witness and the lease floor distinguish a dead client from an unobserved one.

Reservations are held until the exact recovery acknowledgement arrives. Incarnation and sequence cursors move monotonically. Those two invariants are more important than incidental timing values: they are what make retried delivery and reconnect recovery safe.

Roll out lease or recovery changes additive-first, replace the whole fleet before relying on the new rule, and keep rollback tables intact. A hard cut-off is simpler only until one old node or client is still present; choose that trade-off consciously.

## Health and shutdown

`/healthz` means the process can answer. `/readyz` means it is currently safe to send work, with hysteresis so a flapping dependency does not flap the fleet. `/metrics` stays fixed-cardinality.

SIGTERM starts bounded drain: stop accepting new work, finish or deliberately fail in-flight work, and close sockets with the restart close code. A shutdown that waits forever is a correctness incident because it blocks deploys; a shutdown that drops durable work is worse. Bound both sides.

During a deploy a second Sync is already serving when the first one gets SIGTERM. The first one stops listening, tells the other over Postgres (`NOTIFY chalk_sync_handover`), and lets its Episodes go one after the other within five seconds, the whiteboard and helper sockets of a class together with its Sync sockets. An Episode that somebody has already joined at the other Sync goes at once, because people on two Syncs do not hear each other. External operations it has claimed are finished or given back. A Sync that crashes or is killed does none of this: its Episodes come back all at once.

Every WebSocket upgrade the router refuses (draining, an invalid upgrade, a direct-path limit) leaves one `sync.http.upgrade_rejected` row with its status and reason, and every upgrade it accepts leaves `sync.websocket.handshake`. Both go to the trace dataset with the rest of Sync's socket rows. So a client's failed dial with neither row never reached Sync's router: look at the edge or the network, not at Sync.

## Admission and transport security

Admission verifies API-issued Ed25519 credentials locally. Sync does not call back into the API to decide whether a presented token is valid on the hot path.

Trace context may travel inside client frames, with the session identifier in baggage, because that is how one user's evidence joins the server journey. Never put trace or session context onto server frames where it would become ambient cross-user correlation.

Every live socket, whether it came through the Tunnel or the direct proxy, holds a slot under one node-wide ceiling (`CHALK_SYNC_MAX_NODE_SOCKETS`, default in `ChalkSync.Transport.NodeSockets`). A full node refuses new upgrades with 503 `server_full` and `retry-after`, so clients back off instead of pushing the BEAM past the container's memory limit and dropping every class on the node. The direct proxy's per-IP and per-Tenant bounds sit inside that ceiling.

## Operational judgment

Prefer small, explicit transactions over clever cross-process locking. Use database rows for work ownership and make every lane's claim bounded and skippable by other workers.

When a durable behavior changes, prove the failure cases, not only the happy path: connection loss before commit, after commit before delivery, redelivery after reconnect, rollback with old rows present, and a fleet containing both old and new Sync nodes.

Performance work must preserve authority order. A cache, batch or queue that can acknowledge before Postgres commits is not an optimization; it is a new consistency bug.

## Agent cards and private messages

With `agents=1`, Sync delivers episode-scoped cards to their sender and audience, responses only to the sender and responder, and private person-to-agent messages only to their two participants. Card revisions revoke removed viewers. Cards and private messages are deleted with Episode retention. Image blocks are rejected until attachment access covers cards.
