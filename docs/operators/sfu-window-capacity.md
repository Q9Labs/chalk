# Scheduled Chalk SFU capacity

A Scheduled Episode is a plan. It does not open a Space, move a live Episode, or
end it at the expected end time. Use the booking API for the plans and keep the
standing SFU fleet in its existing infrastructure.

The controller plans in packets per second, the unit every SFU node admits in.
Each pass it reads the live `/readyz` of every standing and window node: its
`packetBudget`, what it reserves now, and its `episodePackets` table, which says
what a class of each size reserves. A node that is draining, guarded by its host
or not admitting gives no room, and neither does one whose running classes grew
past its budget. It then packs, largest first, onto that live
headroom:

- the remaining growth of each live class, on its own node, up to the size it was
  placed for (its booking, or four Participants when unbooked);
- each class the API refused for room in the last two minutes (`sfu_pending_demand`),
  unless it belongs to a booking (the one whose 25-minute window has opened, not
  yet ended, starting nearest now): that booking then counts it, from now instead
  of its scheduled start, and the Space's later bookings keep their own starts;
- the booked classes running at each moment a booking starts within the next 25
  minutes, sized by their bookings (four when a booking names no one). Each such
  overlap is packed and the one that needs the most nodes is the plan. An
  in-progress booking already covered by a live Episode counts through that
  Episode instead.

Classes that fit nowhere open window nodes of `packetBudget` 36,000, and then
more nodes open until two unbooked classes (four Participants, 7,000 each with
one camera per Participant) could still start, which covers a burst while a new
node boots. Each class is priced with the table of the node it lands on; a window
node not yet open is priced with the table of a live node of its size, so the
plan follows the SFU's cost model without a copy of it, and a node never takes a class larger than its table
lists, so nodes of different sizes pack correctly. A class larger than any window
node admits is planned at the largest class one holds (`oversized_classes` on the
plan line), so it never keeps opening nodes it cannot use. A window node whose SFU stops
answering keeps its classes for one minute; after that they are packed again
elsewhere, so recovery finds room. The SFU still decides admission.
The controller runs at most 20 window nodes at once; the node-hour budget below
is what bounds spend.

A window node drains only when the plan without it opens no node and keeps the
reserve, it has served for at least five minutes, and that has held for ten
minutes in a row. Load that comes back inside the ten minutes restarts the clock,
so a drain cannot flap into a create. One node drains at a time, the one that
reserves least. Each pass logs `event=sfu_window.plan` with `new_nodes`,
`shortfall_packets`, `spare_starts`, `release`, `packed_classes` and
`growth_packets`; a controller budget or provider failure shows as
`budget_limited=true` or as `new_nodes` staying above zero.

The controller passes every 15 seconds, and sooner when it has a reason. The API
notifies the Postgres channel `chalk_sfu_window_demand` when a new Episode binds
the Chalk SFU or is refused for room, and a trigger notifies it when a booking is
added, moved or cancelled, so the controller, listening on its own database connection,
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
Grant the controller role (`chalk_sfu_window_controller` in production)
`SELECT` on `scheduled_episodes`, `spaces`, `episodes`, `participants` and
`sfu_pending_demand`, and on the `id` and
`media_plane_provider_config` columns of `tenants`. Give it `SELECT`, `INSERT`,
`UPDATE`, and `DELETE` on `sfu_window_nodes`. The migrations grant the rest when
the role exists: `SELECT` on the `episode_id`, `kind`, `state` and
`lease_expires_at` columns of `recording_jobs`, for the delete check, and
`SELECT`, `INSERT` and `UPDATE` on `recording_colocated_capture_workers`. It
does not need the database owner password. The Chalk API has no DigitalOcean
credentials.

| Setting                                                                                                 | Value                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHALK_SFU_WINDOW_ENVIRONMENT`                                                                          | `nightly` or `production`, matching the database, provider account, and certificates                                                                                                                       |
| `CHALK_SFU_WINDOW_MODE`                                                                                 | `scale` for normal operation or `retire` for rollback                                                                                                                                                      |
| `CHALK_SFU_WINDOW_DATABASE_URL`                                                                         | Direct controller DB connection; use `sslmode=verify-full` for remote endpoints                                                                                                                            |
| `CHALK_SFU_APPLICATION_ID`                                                                              | Same pool identity as in the API                                                                                                                                                                           |
| `CHALK_SFU_SERVER_NAME`, `CHALK_SFU_CA_FILE`, `CHALK_SFU_CLIENT_CERT_FILE`, `CHALK_SFU_CLIENT_KEY_FILE` | Same control trust settings as in the API; the file paths are the managed paths under `/home/chalk-sfu-window/secrets/`                                                                                    |
| `CHALK_SFU_WINDOW_PROVIDER_TOKEN`                                                                       | Dedicated DigitalOcean token for this environment; read Droplets and firewalls; create and delete Droplets                                                                                                 |
| `CHALK_SFU_WINDOW_SNAPSHOT_ID`, `CHALK_SFU_WINDOW_REVISION`                                             | Ready-to-boot 2 vCPU snapshot and the exact SFU SHA it runs                                                                                                                                                |
| `CHALK_SFU_WINDOW_REGION`, `CHALK_SFU_WINDOW_VPC_UUID`                                                  | Window pool home region and its VPC                                                                                                                                                                        |
| `CHALK_SFU_WINDOW_EXTRA_REGIONS`                                                                        | Optional: more window regions, each with its VPC, as `fra1=<vpc uuid>,lon1=<vpc uuid>` (see [SFU regions](sfu-regions.md#window-nodes-in-more-than-one-region)); unset runs the home region alone          |
| `CHALK_SFU_WINDOW_FIREWALL_ID`                                                                          | ID of the pre-created firewall targeting the environment's window firewall tag                                                                                                                             |
| `CHALK_SFU_WINDOW_BUDGET_NODE_HOURS`                                                                    | Rolling 31-day create budget, default 3,000 node-hours, at most 14,880 (20 nodes for 31 days)                                                                                                              |
| `CHALK_SFU_NODES`                                                                                       | The static standing nodes, exactly as the API lists them; the plan reads their live headroom every pass. Empty only with `CHALK_SFU_STANDING_REGIONS` set                                                  |
| `CHALK_SFU_STANDING_REGIONS`                                                                            | Optional `region=<VPC UUID>` list: one standing node kept in each region and replaced blue/green ([Standing nodes the window controller keeps](sfu-regions.md#standing-nodes-the-window-controller-keeps)) |
| `CHALK_SFU_WINDOW_CAPTURE_CA_CERT`, `CHALK_SFU_WINDOW_CAPTURE_CA_KEY`                                   | Optional, both or neither: the environment's capture CA certificate and key (`certs <env> capture-ca`), each PEM file base64-encoded on one line (`base64 -w0`), so each node gets a capture worker        |

The journal records the firewall ID with each launch. Retire all nodes using
the old firewall before changing that ID. A replacement snapshot must support
the drain incarnation precondition reported by `/readyz`.

### Capture beside a window node

A snapshot built with `capture.conf` in the environment's private directory
carries the capture worker's image and templates and the bridge CA, and turns
the SFU's local capture tap on when `capture.conf` says `CAPTURE_TAP=on`. It
never carries a worker identity. With the capture CA settings above, the
controller registers the node's worker in `recording_colocated_capture_workers`
in the transaction that reserves the node, signs a 7-day certificate for
`workeridentity.ColocatedWorkerID(<environment>, <node ID>)` and sends it with
the Droplet, which writes it to `/run/chalk-window-capture`. `window-boot`
checks that it names this Droplet, installs it as the worker's Podman secrets,
renders the worker's limits for the node's size (`GOMEMLIMIT`, `MemoryHigh`,
`MemoryMax` and `OOMScoreAdjust=1000`, as on a standing node) and starts the
worker after the SFU. A node created without an identity, with one for another
node, or whose worker cannot be installed or started serves calls and the fleet
takes its captures. Nothing renews the certificate: a window node stops taking
Episodes at six days (`sfufleet.MaxWindowNodeAge`, drain reason `age`), a day
before it expires, and is never reopened. Deleting the node revokes its worker
in the same transaction that marks it deleted, also after the capture CA
settings were removed. The identity travels in the Droplet's user data, so `window-boot`, once it
has read what it needs, rejects the metadata service for every user but root
(an `iptables` owner rule), the SFU and worker containers included; root keeps
cloud-init's copy, and the controller never logs it. The capture CA's key sits in
`controller.env` beside the provider token and the database URL, readable only by
the controller's user and root, and the controller never logs either CA setting or
quotes one in an error; rotating the capture CA means editing `controller.env` and
shipping a managed release. To take
captures off every window node, remove the two capture CA settings and ship a
managed release; to take them off one node, revoke its worker with
`apps/api/db/operator/revoke-colocated-capture-worker.sql`.

A window node runs the build its snapshot was made at, so Promote rebuilds the
snapshot when a release moves the SFU on. Its `sfu-window-image` job reads the
pinned `CHALK_SFU_WINDOW_REVISION` and compares it with the release the way
`scripts/releases/sfu_nodes.py` compares a standing node: a pinned build that
already has the release's SFU source (`features/media/sfu`, without tests,
scripts and notes) stays, including one past the release. When the controller
settings hold the capture CA (window nodes run the worker), the pinned build
must also have the capture worker's source, as on a standing node. Otherwise the job runs
`infrastructure/sfu/window-image build` and `verify` at the release commit,
writes the new `CHALK_SFU_WINDOW_SNAPSHOT_ID` and `CHALK_SFU_WINDOW_REVISION`
into the controller's SecureString and changes nothing else in it
(`scripts/releases/sfu_window.py pin`). Before the pin the job copies the
snapshot to every region window nodes run in, `CHALK_SFU_WINDOW_EXTRA_REGIONS`
included (a DigitalOcean image transfer keeps its ID). The release's live-call wait and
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
(`event=sfu_window.drain`) with the node, `reason` (`excess`, `age`,
`revision`, `protocol` or `packet_budget`), `node_revision`, `controller_revision` and the
node's live `allocations`; a drained node that the plan needs again writes
`SFU window node reopened`.

Use `chalk-sfu-window-<environment>` and
`chalk-sfu-window-<environment>-firewall` only for the controller's nodes. Attach
the pre-created firewall only to the latter tag. Allow the API/controller's
source addresses to TCP 8443 and the SFU's public media ports (UDP 50000, TCP 50000
and TCP 443) to clients. The controller does not open SSH.

A standing node that is draining, guarded by its host (`host.admissionReason`)
or not ready gives the plan no room, so a deploy or operator drain opens window
capacity instead of refusing new classes until it ends. It keeps serving the
classes bound to the boot it reports (`nodeIncarnation`), so their growth stays
on it. Classes on a silent node, or bound to an earlier boot of a node that
restarted and lost their allocations, are packed again as if new, because
nothing proves they are still served. Each plan line reports `standing` and
`standing_admitting`.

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
   Both are equal peers: the API reads each node's packet budget from its
   `/readyz`, so no ceiling is configured per node. Deploy the schema
   and dynamic-routing API, then watch a small scheduled window before routing
   the full peak. The release itself restarts the controller.
3. To stop new changes immediately, stop the controller with
   `systemctl stop chalk-sfu-window-controller.service`; the API retains
   existing routing. To unwind, set `CHALK_SFU_WINDOW_MODE=retire` in the SSM
   controller environment and run the managed release. The controller then runs
   until all known window Droplets are gone. It fences bindings before drain,
   waits for no live Episode binding and two empty observations on the same
   boot, then deletes by verified provider ID. A node whose Episodes have all
   ended also stays while a capture of one of them holds a lease, because the
   worker beside it is still sealing and uploading the last bundle; a lease
   lapses 90 s after its worker stops, so a dead capture cannot keep a Droplet.
   Do not roll back to an API that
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
