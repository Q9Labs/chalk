# Observability

Observability explains what happened to one call well enough to act on it. Code, the observability registry, generated kernels and checks own event names, fields, constants and wire shapes; this file keeps the operating judgment.

## Correlation and investigation

Keep one trace across the API, Sync, SFU, SDKs and recorder. Journey context must survive service boundaries, and evidence must be searchable by the identifiers a reporter or operator already has. A missing client report is evidence of missing evidence, never proof that the call succeeded.

When investigating, start from the smallest durable fact: an Episode identifier, a participant session, a recording, or a problem report. Then widen to the journey and the service rows around it. Do not infer a successful path from the absence of a failure event; prove both the expected terminal fact and the completeness of the evidence stream.

`pnpm diagnose:call` is the first reader for one call. Treat its thresholds and coverage rules as diagnostic aids, not as product truth. When it cannot prove a chain, inspect the registry-backed source rows rather than adding another prose copy of their fields here.

## Rules for new telemetry

A new event earns its cost by answering an operational question. Keep cardinality bounded, keep identifiers out of metric labels, prefer cumulative counters, use the registry's error allowlist, and never emit secrets, tokens, media, transcripts, request bodies or user-authored content. Diagnostics must degrade to silence rather than break the product path.

Sample success aggressively when volume makes it necessary; keep failures and their causes. Every client-visible lifecycle needs a ledger fact written with the state change it describes. If a lifecycle cannot produce that fact, say what the missing fact means and how an operator recognizes incomplete evidence.

## Evidence and client telemetry

Client telemetry is evidence, not authority. It can be delayed, dropped, truncated by a browser, or missing entirely. Delivery must be bounded per tenant and must fail closed when the caller is not bound to the evidence source. Acknowledged evidence may leave the hot path; unacknowledged evidence needs retry behavior that survives process restarts.

A session is complete only when the evidence stream proves its terminal state. Use a grace period before calling a session cut short: five minutes is the operating compromise between slow final delivery and a real browser crash. Legacy evidence has different completeness rules; do not apply new invariants to old rows.

Upload failures deserve special attention because browser network and storage failures often hide the original user-visible failure. Preserve the failure kind and enough local context to distinguish product failure from delivery failure.

Every row lands in one Axiom log dataset, `chalk-api-prod`, and traces in `chalk-prod-traces` (`observability/registry/core.json` under `axiom`). A server row's attributes each become a column. A client row the API relays keeps its fields in its body, and only the registry's `evidence_columns` become columns, so readers can filter on them without parsing the body. The media connection is one of them under its registry name, `media_connection_id`, and its older name, `connection_id`, which the SFU writes, and the diagnose kernel reads either name as the same connection. Columns are the budget that matters: past the plan's limit (1,024 fields per dataset on Axiom Cloud), Axiom rejects every event that would add a column, and free-form log attributes count as much as registry fields. `node infrastructure/observability/axiom-columns.mjs --check` measures the real column count against the limit, read-only, and fails at 90%.

## Chalk SFU judgment

The SFU's host-local journal is the complete record; exported telemetry is the filtered operational view. When they disagree, trust the journal for what the node saw and the export loss counters for what the warehouse missed.

Media quality is a per-leg question. Separate capture, ingress, egress, transport and render evidence before blaming a side. An unmute measurement starts at the user's intent and ends at audible media at a listener; intermediate offer or packet timings explain a miss but do not define it. Current operating budgets are judgment targets, not protocol constants: 1.25 s p95 for a listener already subscribed to the leg and 2.25 s p95 when a new subscription is needed.

During an outage, pair client-reported interruption with server-observed connection loss and recovery. Neither side alone proves perceived silence. Export loss is itself an incident signal: a healthy call with missing rows is not observability success.

Placement sends a new Episode to the node with the most room, so one node that serves with its logs in its journal hides the SFU side of every call it takes, and a fresh window node takes them all. The API names each node's export state when the node enters placement; read a node marked off as export loss for every Episode on it, not as a sick node.

## Deploy markers

Every deploy of the API, Sync, SFU or web leaves a `release.deployed` row in the log dataset and a line on Axiom's charts, written by `scripts/observability/emit-deploy-marker.mjs`. The managed release workflow (`.github/workflows/ci.yml`, which Promote, Hotfix and their rollbacks call) marks the API, Sync and web; `infrastructure/sfu/deploy` marks each node it restarts, for a release and for an operator.

A marker is context, so it must never fail or hold up a deploy or a rollback. A missing marker therefore proves nothing, and a deploy just before a failure is a lead, not a cause.

`CHALK_AXIOM_DEPLOY_TOKEN`, a secret of the GitHub `production` environment, is an advanced Axiom token that may ingest into the log dataset and create annotations, and nothing else. Without it the API, Sync and web leave no marker, and an SFU node leaves only its row, through its own log token.

## Alerts

Alerts are questions with consequences. Before adding one, write the operator action it triggers and the evidence that distinguishes real user harm from telemetry loss. Thresholds belong in the alerting code and runbooks; this document does not copy them.

Recording alerts need special care because capture, render, upload and finalization fail independently. Preserve the failure stage and code, then page on user-visible artifact loss rather than every retriable internal failure.

## Workers off the API host

Recorder workers, SFU window nodes and the transcription dispatcher run where no operator looks by default. Each either exports to the API's log store or says, on a row that reaches it, that it does not and why. A recorder worker with no endpoint of its own asks the control plane, over its mTLS identity, for the recorder workers' grant (`CHALK_RECORDER_WORKER_OTLP_{LOGS,TRACES,METRICS}_HEADERS` on the API, never the API's own tokens) and holds it in memory only. Without that grant the worker logs `reason=not_offered` to its journal, and the API logs the same `recorder.telemetry_export` event with the worker and its role, so the store shows which workers send it nothing. The dispatcher's own log stays in CloudWatch; the API logs every failure the dispatcher reports and relays its failure events through an allowlist, so a failed Transcript's reason is in the store and on the Transcript itself.

## Operational ownership

- Keep the journey ledger transactional with the lifecycle it records.
- Keep sensitive data out of telemetry even when a field seems operationally convenient.
- Keep recorder, annotation, MCP, transcription and media-plane telemetry in the registry instead of copying event catalogs into prose.
- When a user-visible lifecycle changes, update the ledger, registry, generated artifacts and observability proof together.
- When a report or export pipeline changes, prove what happens to delayed, duplicate and missing evidence before relying on the new signal.
