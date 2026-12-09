# Scheduled Chalk SFU capacity

A Scheduled Episode is a plan. It does not open a Space, move a live Episode, or
end it at the expected end time. Use the booking API for the plans and keep the
standing SFU fleet in its existing infrastructure.

The controller looks ahead 25 minutes. It adds the peak concurrent booking
load to live Chalk SFU load. An in-progress booking already covered by a live
Episode in that Space contributes only the remaining expected load. A class
with up to three expected Participants takes one planning slot; four to six
take two, and larger calls take a node. The SFU still decides admission. This
estimate includes the SFU's screen-share reservation, but it is not a claim
about measured video or colocated capture performance.

A 2 vCPU window node is planned for four class slots. A booked window or live
overflow keeps one node's worth of spare capacity. The controller runs at most 20 window
nodes at once; the node-hour budget below is what bounds spend. Ordinary off-window load
within the standing capacity does not provision nodes. A controller budget or
provider failure may leave a scheduled window short of capacity; look for
`required_nodes > target_nodes`, `budget_limited=true`, and a persistent gap
between `online` and `target_nodes` in its logs.

The controller passes every 15 seconds, and sooner when it has a reason. The API
notifies the Postgres channel `chalk_sfu_window_demand` when a new Episode binds
the Chalk SFU, and the controller, listening on its own database connection,
plans half a second later. One pass creates every node the plan is short, and
while a node boots the controller passes every 3 seconds, so the node takes
Episodes within seconds of its `/readyz` admitting them. A booting node that
does not answer yet does not fail the pass; one that never becomes ready logs
`sfu_window.boot_timeout` and is deleted after 20 minutes. The gap between
passes grows by 2 seconds per window node, up to 15, so the controller stays
near one DigitalOcean request a second.

## Run the controller

Production runs the controller as the system service
`chalk-sfu-window-controller.service` under the dedicated `chalk-sfu-window`
user. The managed release builds `apps/api/cmd/sfu-window-controller` into the
API image, so the host installs exactly the binary built with that release's
API. During deployment the host controller extracts that binary from the
digest-pinned API image through root Podman before runtime cutover, so the API
runtime user does not control the credentialed executable. After API and Sync
promotion succeeds and the durable release pointer is published, the host
installs the controller independently at
`/usr/local/bin/chalk-sfu-window-controller`, installs the hardened systemd
unit, writes `/home/chalk-sfu-window/controller.env` and the mTLS files under
`/home/chalk-sfu-window/secrets/`, restarts the service, and fails the release
run unless the service completes one successful reconcile pass. That first pass
must read the demand, scheduling, tenant-configuration, and node-journal tables
after connecting to the database and acquiring the controller lease; missing
grants therefore fail the gate. The service user has no login. The unit keeps
`NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`, and
`ReadWritePaths=/home/chalk-sfu-window`.

The environment comes from the SecureString suffix
`sfu-window-controller/controller.env` under the managed release parameter
prefix. The deployment copies the existing provider-bridge server certificate,
server key, and Sync client CA inputs into the controller's `secrets` directory
for the controller only. Its environment is not published with the API and Sync
environment and is not registered as a Podman secret, so the API runtime user
and API container do not receive the DigitalOcean credential directly.

This is credential non-proliferation, not a complete host privilege boundary.
The API also uses the host instance role for AWS KMS and archive storage, and
EC2 instance metadata does not distinguish the chalk runtime UID or its
containers from other host processes. A compromised API runtime user could
therefore use the instance role's managed-prefix SSM and KMS permissions to
recover the controller credential. Do not treat the host alone as a security
boundary between the API and DigitalOcean; real separation needs narrower
instance-role permissions or a separate host/network identity.

Use a direct connection to the environment's own database, not a
transaction-pooled endpoint: the controller holds a session advisory lock.
Grant the controller role `SELECT` on `scheduled_episodes`, `spaces`,
`episodes`, and `participants`, and on the `id` and
`media_plane_provider_config` columns of `tenants`. Give it `SELECT`, `INSERT`,
`UPDATE`, and `DELETE` on `sfu_window_nodes`. It does not need the database
owner password. The Chalk API has no DigitalOcean credentials.

| Setting                                                                                                 | Value                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `CHALK_SFU_WINDOW_ENVIRONMENT`                                                                          | `nightly` or `production`, matching the database, provider account, and certificates                                    |
| `CHALK_SFU_WINDOW_MODE`                                                                                 | `scale` for normal operation or `retire` for rollback                                                                   |
| `CHALK_SFU_WINDOW_DATABASE_URL`                                                                         | Direct controller DB connection; use `sslmode=verify-full` for remote endpoints                                         |
| `CHALK_SFU_APPLICATION_ID`                                                                              | Same pool identity as in the API                                                                                        |
| `CHALK_SFU_SERVER_NAME`, `CHALK_SFU_CA_FILE`, `CHALK_SFU_CLIENT_CERT_FILE`, `CHALK_SFU_CLIENT_KEY_FILE` | Same control trust settings as in the API; the file paths are the managed paths under `/home/chalk-sfu-window/secrets/` |
| `CHALK_SFU_WINDOW_PROVIDER_TOKEN`                                                                       | Dedicated DigitalOcean token for this environment; read Droplets and firewalls; create and delete Droplets              |
| `CHALK_SFU_WINDOW_SNAPSHOT_ID`, `CHALK_SFU_WINDOW_REVISION`                                             | Ready-to-boot 2 vCPU snapshot and the exact SFU SHA it runs                                                             |
| `CHALK_SFU_WINDOW_REGION`, `CHALK_SFU_WINDOW_VPC_UUID`                                                  | Window pool region and VPC                                                                                              |
| `CHALK_SFU_WINDOW_FIREWALL_ID`                                                                          | ID of the pre-created firewall targeting the environment's window firewall tag                                          |
| `CHALK_SFU_WINDOW_STANDING_SLOTS`                                                                       | Verified standing capacity, accounting for the API's standby packet ceiling                                             |
| `CHALK_SFU_WINDOW_BUDGET_NODE_HOURS`                                                                    | Rolling 31-day create budget, default 3,000 node-hours, at most 14,880 (20 nodes for 31 days)                           |
| `CHALK_SFU_NODES` (optional)                                                                            | The standing nodes, exactly as the API lists them; a draining or silent one stops counting toward standing capacity     |

The journal records the firewall ID with each launch. Retire all nodes using
the old firewall before changing that ID. A replacement snapshot must support
the drain incarnation precondition reported by `/readyz`.

A window node runs the build its snapshot was made at, so Promote rebuilds the
snapshot when a release moves the SFU on. Its `sfu-window-image` job reads the
pinned `CHALK_SFU_WINDOW_REVISION` and compares it with the release the way
`scripts/releases/sfu_nodes.py` compares a standing node: a pinned build that
already has the release's SFU source (`features/media/sfu`, without tests,
scripts and notes) stays, including one past the release. Otherwise the job runs
`infrastructure/sfu/window-image build` and `verify` at the release commit,
writes the new `CHALK_SFU_WINDOW_SNAPSHOT_ID` and `CHALK_SFU_WINDOW_REVISION`
into the controller's SecureString and changes nothing else in it
(`scripts/releases/sfu_window.py pin`). The release's live-call wait and
deploy need the job, so the deploy that follows hands the controller the new
pin, and the controller then drains window nodes still on the old build. Once
that deploy succeeds, `sfu-window-prune` deletes every production window
snapshot except the new one and the one it replaced; a release that did not
deploy deletes nothing, because the running controller may still launch from an
older snapshot. The job runs this master revision's tooling against a second
checkout of the release. A failed build or verify deletes its snapshot and
stops the release before anything deploys, as a standing node that cannot be
upgraded does. To go back, put the previous SSM version of the settings back and
deploy; its snapshot is the one kept.

The job runs only when the production environment variable
`CHALK_SFU_WINDOW_IMAGE_RELEASE` is `true`, and then needs:

- `CHALK_SFU_WINDOW_IMAGE_DIGITALOCEAN_TOKEN`, a production environment secret:
  a DigitalOcean token that can create, read and delete Droplets, tags,
  firewalls and snapshots and read SSH keys. It is not the controller's token,
  which cannot make snapshots.
- `CHALK_SFU_WINDOW_CONTROL_ADDRESSES`, a production environment variable: the
  API host's public addresses as CIDRs, the only sources a window node's host
  firewall admits to the control port. The job adds its runner's address so
  `verify` can reach the clone; the node still accepts only the API's and the
  operator's certificates.
- `window-server.crt` and `window-server.key` in `CHALK_SFU_DEPLOY_BUNDLE`: run
  `infrastructure/sfu/certs production window-server`, then
  `infrastructure/sfu/ci-secret publish production`. `window-image` refuses a
  certificate with less than 90 days left, so reissue both before then.
- `ssm:GetParameter` and `ssm:PutParameter` on
  `<prefix>/sfu-window-controller/controller.env` for the role in
  `CHALK_MANAGED_DEPLOY_ROLE_ARN`. The parameter uses the `aws/ssm` key.

A build costs one 2 vCPU builder and one verify clone for about 20 minutes.
The two kept snapshots cost about $1 a month. With the job off, or for a
hotfix, which does not run Promote, an operator runs the same two
`window-image` commands and `sfu_window.py pin` by hand. The `sfu-window-revision` alert fires
when SFU nodes report more than one build for most of ten minutes. The
controller drains a node whose build differs from `CHALK_SFU_WINDOW_REVISION`,
and every drain writes one `SFU window node draining` line
(`event=sfu_window.drain`) with the node, `reason` (`excess`, `revision`,
`protocol` or `packet_budget`), `node_revision`, `controller_revision` and the
node's live `allocations`; a drained node that the plan needs again writes
`SFU window node reopened`.

Use `chalk-sfu-window-<environment>` and
`chalk-sfu-window-<environment>-firewall` only for the controller's nodes. Attach
the pre-created firewall only to the latter tag. Allow the API/controller's
source addresses to TCP 8443 and the SFU's public media ports (UDP 50000, TCP 50000
and TCP 443) to clients. The controller does not open SSH.

With `CHALK_SFU_NODES` set, the controller reads each standing node's `/readyz`
every pass. A node that is draining, guarded by its host (`host.admissionReason`),
not ready or silent gives up an even share of `CHALK_SFU_WINDOW_STANDING_SLOTS`
(rounded up), so a deploy or operator drain opens window capacity instead of
refusing new classes until it ends. A draining or guarded node keeps serving the
classes bound to the boot it reports (`nodeIncarnation`), so those classes leave
the load the planner provisions for. Classes on a silent node, or bound to an
earlier boot of a node that restarted and lost their allocations, stay in it,
because nothing proves they are still served. While any standing node is out, the planner keeps its spare headroom even
when the remaining nodes are exactly full or there are none. Each plan log line
reports `standing_unavailable`. Without the variable the controller counts
standing capacity as always available.

Keep standing nodes in the release bundle and in
`CHALK_ALERT_SFU_READY_URLS`. Do not put window nodes in either or in
`CHALK_SFU_NODES`: the API reads their routing from Postgres, not from a startup
environment variable. The standing readiness alert is not a window-capacity
alert.

On an unresolved create, find the journal's exact name in the environment's
provider inventory. The controller adopts the one matching Droplet if it
appears. Never submit another create for the same name. If the provider confirms
the request never created a Droplet, remove only that unfulfilled `starting`
intent with no recorded provider ID. A journal entry stuck in drain needs
operator investigation; silence does not prove emptiness.

## Roll out and roll back

Controller replacement is deliberately independent of API/Sync rollback because the controller tolerates version skew with the API and the schema moves forward only. If a candidate controller fails its readiness check after the release pointer is published, the deployment restores the binary, unit, environment, and mTLS files copied immediately before replacement, preserves the prior service's enabled and active state, and requires a previously active service to become ready again. On a first managed installation it stops and disables the candidate and removes its files. In either case the already-promoted API and Sync stay on the new release and the release run fails. A retry of that release does not treat an active old controller as proof: it compares the installed binary, unit, environment, mTLS files, and recorded input versions with the release candidate, then repeats the gated replacement when they differ. Reboot restore does not repair or replace the controller: systemd starts whatever controller files are installed. A later API rollback to a release that predates controller management leaves the independent service installed and enabled.

1. Prove the exact release and image in Nightly with a 20-class booking against a
   disposable environment. Record the plan, available Droplet IDs before the
   start, media completion, host headroom, and provider disappearance after the
   expected end. Keep a real Episode beyond the expected end to check that the
   controller waits for it instead of ending it.
2. For a separately approved production rollout, first establish two standing
   2 vCPU nodes and verify both with the existing release and readiness checks.
   Drain and replace the 1 vCPU standby without taking down the primary. Verify
   the API's standby ceiling before counting its class slots. Deploy the schema
   and dynamic-routing API, then watch a small scheduled window before routing
   the full peak. The release itself restarts the controller.
3. To stop new changes immediately, stop the controller with
   `systemctl stop chalk-sfu-window-controller.service`; the API retains
   existing routing. To unwind, set `CHALK_SFU_WINDOW_MODE=retire` in the SSM
   controller environment and run the managed release. The controller then runs
   until all known window Droplets are gone. It fences bindings before drain,
   waits for no live Episode binding and two empty observations on the same
   boot, then deletes by verified provider ID. Do not roll back to an API that
   only knows standing nodes while any live Episode is bound to a window node.
   Stop the controller after retirement and leave the additive schema in
   place when rolling back the binaries. Production migrations are
   forward-only; follow the [incident runbook](incident.md).

At the supplied $0.0268 per 2 vCPU node-hour, four extra nodes for four hours
plus 25 minutes each day for 31 days cost about $14.68. This excludes standing
nodes, image storage, transfer, and time waiting for a live Episode to finish.
The default budget stops new creates before approximately $80.40 of tracked node-hours. At the
budget it retires excess capacity after the last bound Episode ends; it does
not interrupt an Episode to cap the bill.
