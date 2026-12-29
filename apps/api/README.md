# Chalk API

Go control-plane API for Chalk. Keep process wiring thin in `cmd/main.go`, HTTP in inbound adapters, domain logic behind composable boundaries, and provider-specific details in adapters.

Public REST routes live under `/v1`. Operational routes (`/healthz`, `/readyz`) stay unversioned. For the endpoint design loop see [`docs/route-workflow.md`](docs/route-workflow.md); for Postgres, `sqlc` and `goose` see [`docs/database-workflow.md`](docs/database-workflow.md).

Run `apps/api/scripts/gate.sh describe` from the repository root to inspect the gate. `node apps/api/scripts/dev-services.mjs start` starts local Postgres and Redis. `apps/api/scripts/smoke-lifecycle.mjs` smoke-tests a running API and a clean SIGTERM exit.

## Runtime config

The API reads its settings from environment variables. Find the variables, defaults, and startup validation in [the config package](internal/config).

**Capabilities.** `CHALK_RECORDING_ENABLED` and `CHALK_TRANSCRIPTION_ENABLED` default to `true` outside `local` and `false` in `local`. Missing provider credentials never disable a capability: a deployment that does not want one must set its flag to `false`. A disabled capability returns `503 service_unavailable` on its public routes, and `/readyz` reports each capability as `enabled` or `disabled`.

**Rate limits.** `CHALK_API_RATE_LIMITS=off` is allowed only with `CHALK_API_ENV=local` and disables only the authenticated read and write policies. Do not use it to test rate-limit handling. `CHALK_API_TRUSTED_PROXY_CIDRS` lists the proxies allowed to supply `CF-Connecting-IP` or `X-Forwarded-For`. Non-local environments rate-limit through Redis.

**Direct door.** `CHALK_API_DIRECT_URL` is advertised as `directSignalingUrl` in Chalk SFU join grants (see `docs/operators/direct-sync-path.md`). Leaving it empty turns the direct door off for new joins without a web deploy.

**Service principals.** Operators register services through API configuration only. The existing dashboard variables are unchanged: `CHALK_API_SERVICE_ID`, `CHALK_API_SERVICE_SECRETS` and `CHALK_API_SERVICE_SCOPES` are all set or all unset; the secrets and scopes are comma-separated. Only this service may inspect, approve or deny MCP OAuth consent requests, subject to its existing scopes and Tenant ownership.

Set `CHALK_API_SERVICE_PRINCIPALS` to a JSON array to register additional services, with or without the dashboard variables:

```json
[
  {
    "id": "service-a",
    "secrets": ["replace-with-a-unique-random-secret"],
    "scopes": ["tenants:read", "tenants:write", "spaces:read"]
  }
]
```

Use a stable, unique ID and a nonempty list of scopes and secrets for each service. Each secret must be at least 32 characters, contain no whitespace, and not be an API key, the local System token, or a secret assigned to another service (including the dashboard). Inject the JSON as a secret, not as checked-in config. To rotate, add the new secret to the same service, deploy callers, then remove the old one. Changing a service ID does not transfer Tenant ownership.

A service is never System. It owns and sees only the Tenants it creates. Repeating `POST /v1/tenants` with the same `external_id` returns the existing Tenant unchanged for that service; another service can use the same `external_id` for its own Tenant. With `tenants:write`, a service may patch only `name`, `cors_allowed_origins`, `recording_render_mode`, `recording_chat` and `transcript_language`. Services cannot create or rotate API keys that carry `tenants:write`. The owning service can offer a Tenant to a person's dashboard account through the explicit handover lifecycle in [`docs/tenant-handover.md`](../../docs/tenant-handover.md); acceptance transfers ownership to the dashboard service, revokes existing Tenant API keys, and disables webhook endpoints.

**CORS.** `CHALK_API_CORS_ALLOWED_ORIGINS` lists origins every route accepts. A Tenant's `cors_allowed_origins` also apply to its own `/v1/tenants/{tenant_id}/...` routes and to the tenant-free routes that take a participant sync credential (chat attachments, presenting, whiteboard files): a preflight to those routes is answered for any origin, and the real request is answered only when the credential's Tenant allows the origin. `GET /v1/whiteboard/files/availability` takes no credential and returns no caller data, so it answers any origin without credentials.

**Media.** The Chalk SFU is the only media plane. The public `media_plane` field accepts `chalk_sfu`; retired values return `400 space.invalid_media_plane`. SDKs that do not declare `chalk_sfu` receive `409 media.client_unsupported`. Enable and configure the fleet with the `CHALK_SFU_*` settings. When new Episodes are paused or the fleet has no room, the request fails without allocating media. Live Episodes keep their stored bindings.

`CHALK_NEW_SPACE_RECORDING_POLICY` and `CHALK_NEW_SPACE_TRANSCRIPTION_POLICY` set defaults for omitted policies. Deployments using Recording or Transcription must enable Chalk SFU capture.

**Tenant media limits.** `CHALK_TENANT_MAX_CONCURRENT_RECORDINGS`, `CHALK_TENANT_DAILY_RECORDING_MINUTES` and `CHALK_TENANT_MAX_LIVE_EPISODES` default to `0` (unlimited) and skip the managed public Tenant. The daily minutes limit is an admission check, not a mid-recording stop: an admitted recording may run past the allowance, up to the four-hour recording maximum, and counts against its start day. Recording starts are durable Sync commands, so the private provider bridge records the terminal outcome (`tenant.recording_limit_reached`, HTTP 409) and Sync does not retry it.

**Transcription.** Enabled startup needs R2, Redis, a workload secret of at least 32 bytes that matches the dispatcher's SSM secret, the control audience and the dispatcher function name. The API only enqueues a small Lambda wake hint; the minute schedule reconciles lost hints. Public transcript requests never choose providers, keys, priority or retry budgets.

**Webhook encryption.** Outbound webhook URLs and replayable one-time responses are encrypted with process-injected AES-GCM keys (no KMS). Non-local environments need either `CHALK_WEBHOOK_ENCRYPTION_KEY` or a keyring plus current version. During rotation keep the previous version in the keyring so old ciphertext stays readable.

User deletion must call `WebhookRepository.EraseUserWebhookEvents` before deleting the user row. There is no deletion orchestrator or external tombstone authority yet, so a restored backup can revive erased webhook bodies and Endpoint material. Do not declare a restore ready until deletions are replayed; this is a production-readiness blocker.

**Sync and media tokens.** Participant admission returns a five-minute Ed25519 sync JWT, refreshed through the participant `sync-token` route, which reloads generation, capabilities and admission intent from Postgres. The AccessGrant's media JWT is accepted only by participant-bound SFU signaling routes and is never a tenant principal. It is signed with the sync key. When rotating that key, keep the outgoing public key in `CHALK_MEDIA_TOKEN_VERIFICATION_KEYS` for at least five minutes and 30 seconds. One person on several devices is admitted as one Participant per device, sharing `identity_external_id` or `identity_id` (mutually exclusive). The backend must derive that value from its own authenticated subject, because two people given the same key are treated as one person.

**Provider bridge.** Durable Sync media effects use a second private listener (TLS 1.3, client certificate whose sole URI SAN is `spiffe://<trust-domain>/environment/<CHALK_API_ENV>/sync/<sync-node-uuid>`). Every non-local environment must configure all `CHALK_PROVIDER_BRIDGE_*` variables; partial config is rejected.

**Cloudflare.** TURN credentials (`CHALK_CLOUDFLARE_TURN_KEY_ID` and `CHALK_CLOUDFLARE_TURN_API_TOKEN`, created by [`infrastructure/media-relay-access`](../../infrastructure/media-relay-access/README.md)) are set both or neither. They are issued only to callers tied to an accountable owner; guests of the managed public Tenant get STUN only. If TURN is missing or Cloudflare fails, the join still succeeds with STUN.

**Public invites.** Links are four-word codes or ten-letter legacy codes; legacy `cspi1` Ed25519 links stay valid. Hosted environments must set the `CHALK_PUBLIC_INVITE_*` variables defined in `internal/config`. Keep an outgoing public key in `CHALK_PUBLIC_INVITE_VERIFICATION_KEYS` while links it signed must stay valid; removing it invalidates them, while rotating a Space invite invalidates the old link through its stored generation. Native requests with `X-Chalk-Client: react-native` get a legacy link unless they also send `X-Chalk-Invite-Format: code`, which keeps shipped builds working.

## Observability

Logs are structured JSON-capable stdout with stable `service`, `env` and `version` fields. Traces and metrics export over OTLP/HTTP when `CHALK_API_OTLP_ENDPOINT` is set (a base URL; the API adds `/v1/traces` and `/v1/metrics`). The API propagates W3C `traceparent` and mirrors or creates the lowercase `x-chalk-journey-id` response header. A valid `baggage: session.id=<uuid>` becomes a span and log attribute; other baggage is ignored. Request bodies and operation content never enter traces or logs. Successful request logs are off by default (`CHALK_API_REQUEST_LOGS`).

For a short local profiling run, `cd apps/api && CHALK_API_OPERATION_LOGS=1 CHALK_API_PROFILER=1 CHALK_API_REQUEST_LOGS=all go run ./cmd` logs Postgres query timing and mounts `/debug/pprof`. Add `CHALK_API_LOG_LEVEL=debug` to see every query: at the default INFO level only failed queries and ones slower than 50 ms log, while the `chalk.operation.duration` histogram and the query spans still count them all. Never expose the profiler publicly.

## Call problem reports

Set `CHALK_PROBLEM_REPORTS_DISCORD_WEBHOOK_URL` on the API service only, never in a `VITE_` setting or the dashboard service. Unset disables reports (availability is false, submissions return `503 reports.unavailable`); a nonempty URL that is not an HTTPS `discord.com` or `discordapp.com` webhook stops startup. Discord is the record; there is no table. Delivery waits for Discord's acknowledgement and failures return 502 with no retry, because the form keeps the text. The report carries the description, display name and role, Space name and Episode ID, and diagnostics only when the user opts in. User text is Markdown-escaped, mentions are disabled, and URL query strings and fragments are stripped. Limits and the payload shape live in `internal/problemreports` and `internal/adapters/discordreports`.

Run the real-stack proof on Instabox after pushing:

```sh
box run -- 'pnpm install --frozen-lockfile && pnpm --dir sdks/typescript/client exec playwright install --with-deps chromium && node apps/web/tests/dashboard/report-proof.mjs'
```

Only Discord and the media vendor are local fixtures. Evidence goes to `artifacts/report-discord`. A live proof also needs `CHALK_REPORT_LIVE_WEBHOOK_URL`, `CHALK_REPORT_LIVE_PROOF=1` and `CHALK_REPORT_LIVE_ONCE_FILE` (a durable marker outside the checkout). Never retry a live run once the marker exists, because delivery may already have succeeded.
