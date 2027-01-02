# Chalk SFU regions

Standing SFU nodes can run in more than one region, and the API places each new
Episode on a node near the person whose request starts it. A node that names no
region behaves exactly as before, so regions roll out one node at a time and
rolling back is removing the region tags.

## Naming a node's region

`CHALK_SFU_NODES` takes an optional region after each node ID:

```sh
CHALK_SFU_NODES=sfu-a@sgp1=https://203.0.113.10:7443,sfu-b@fra1=https://198.51.100.20:7443
```

The region is a lowercase slug, the provider's own name for where the node runs
(`sgp1`, `fra1`, or another provider's region such as `me-dubai-1`). The API, the
window controller and `validate-runtime` all read the same value. The node ID
stays the stable name Episode bindings record; the region is only a placement
hint, so changing it never moves a live Episode.

## How placement uses it

The API reads the caller's country from Cloudflare's `CF-IPCountry` header on the
routes a guest's own device calls (public Space create, arrival, arrival status
and access refresh). A Tenant's server calls `createEpisode` from wherever it is
hosted, so the edge's country is never used there. Instead the server can pass an
optional `country` in the request body (`country` on `episodes.create` in the
TypeScript server SDK) naming where the class's people are, so a booked class for
students in Saudi Arabia starts in `fra1` straight away. Only a Tenant API key or
service principal can set it; a browser session's `country` is ignored, so a
person cannot pick their own node.

The hint takes an ISO 3166-1 alpha-2 code (`SA`, `GB`, `AE`, `PK`), an alpha-3
code (`SAU`, `GBR`), an English name (`Saudi Arabia`, `United Kingdom`), or the
short forms `KSA`, `UAE`, `UK` and `USA`, in any case and spacing. An empty value,
`XX` and `T1` mean no country. Any other value never fails the call: the Episode
is placed as if no country were given, and the API logs
`chalk_sfu.country_hint_unrecognized` with `tenant_id`, `space_id` and the first 32
ASCII characters of the hint, so a Tenant sending bad values shows up in Axiom:

```apl
['chalk-api-prod']
| where ['attributes.event'] == 'chalk_sfu.country_hint_unrecognized'
| summarize count() by tenant=tostring(['attributes.tenant_id']), hint=tostring(['attributes.country_hint'])
```

`nearestRegions` in
[`apps/api/internal/adapters/chalksfu/region_preference.go`](../../apps/api/internal/adapters/chalksfu/region_preference.go)
lists, for each country, regions from the lowest round trip to the highest.
Placement tries the caller's nearest configured region first and falls back
region by region:

1. A node in the nearest region with room for the whole class wins, by the usual
   fit rule within that region.
2. When no node there has room for the whole class, or every node there is full,
   draining, guarded or silent, the next region in the list is tried, then any
   region the list leaves out, then nodes with no region (window nodes a
   one-region controller opened). Within a region, standing nodes come before
   window nodes, so a Saudi call fills `fra1`'s standing node, then a `fra1`
   window node, and only then spills to `sgp1`.
3. Only when no node anywhere holds the whole class does the class start where its
   first join fits, again nearest first. A full region therefore never refuses a
   call that another region has room for.

A caller with no country, or a country missing from the table, counts as near the
fleet's home region: `CHALK_SFU_HOME_REGION` when set, else the first node in
`CHALK_SFU_NODES`. Keep the region most calls come from first.

With one window region, demand window nodes have no region: the window
controller opens them in `CHALK_SFU_WINDOW_REGION`, and placement uses them only
after every standing node. With more, each names its region (see the next
section). A standing node the controller keeps (see below) has its region and
places like a static one.

An operator can start a proof call on one named node instead, with
`--sfu-node` in [`scripts/prod-proof`](../../scripts/prod-proof/README.md). Such
an Episode runs on that node or is refused, and its row carries `operator_node`.

## Window nodes in more than one region

With only `CHALK_SFU_WINDOW_REGION` set, the window controller opens every
window node there and records no region on it, so placement uses window nodes
only after every standing node, exactly as before regions.

`CHALK_SFU_WINDOW_EXTRA_REGIONS` in the controller's `controller.env` adds
regions, each with the VPC its nodes join there:

```sh
CHALK_SFU_WINDOW_REGION=sgp1
CHALK_SFU_WINDOW_VPC_UUID=<sgp1 vpc uuid>
CHALK_SFU_WINDOW_EXTRA_REGIONS=fra1=<fra1 vpc uuid>
```

`CHALK_SFU_WINDOW_REGION` stays the home region. Each region then plans on its
own: its standing nodes' headroom and its window nodes are its supply, and its
demand is the live classes on its nodes and the classes refused for room whose
caller is nearest it (the API records that region with the refusal). Bookings
name no caller, so they count in the home region, as do a standing node or
class in a region with no window nodes, and a class whose node is lost. Every
region with a standing node keeps room for two more unbooked classes, so when
`fra1-a` nears its last two classes the controller opens a window node in
`fra1`, not `sgp1`. Every extra region needs a standing node, static in
`CHALK_SFU_NODES` or kept by the controller through `CHALK_SFU_STANDING_REGIONS`,
and the controller refuses to start without one: a refused call names the nearest region a node runs in, so a region with no node would
never be named. `MaxWindowNodes` and the node-hour budget still cap all
the demand nodes together, and regions short of room take the free slots in turn. Each window node
records its region, and placement ranks it there.

Every region boots the one pinned snapshot ID. A DigitalOcean image transfer
copies a snapshot to another region under the same ID, and each copy is billed
as snapshot storage there (a few GiB, well under a dollar a month).

To add a region:

1. Create the VPC in the region, or take its default one. The window firewall
   follows the window tags, so it covers the new region's nodes as they start.
2. Add `CHALK_SFU_WINDOW_EXTRA_REGIONS` to the controller's SecureString
   (`sfu-window-controller/controller.env` under the production parameter
   prefix). A region also in `CHALK_SFU_STANDING_REGIONS` must name the same VPC
   in both.
3. Ship a managed release so the controller reads the settings. Promote copies
   the pinned snapshot to the new region first, and every later snapshot before
   pinning it. The controller's first plan line logs `regions` with each region's new nodes.

To remove a region, drop it from the setting and ship. The controller opens no
more nodes there. One still serving counts toward the home region's room, drains
when the plan no longer needs it or at `sfufleet.MaxWindowNodeAge` at the latest,
and is then deleted. To empty the region sooner, set
`CHALK_SFU_WINDOW_MODE=retire` first, which drains every demand window node. The
database change is additive: an older API or controller ignores the region of a
refused call, and rows it writes read as the home region.

## Watching it

Every placed Episode logs `chalk_sfu.placed` with `node`, `sfu_region` and
`caller_country`. The regional hit rate is the share of rows whose `sfu_region`
is the first configured region in that country's list. Client `call_stats` rows
carry `country` and `rtt_ms`, so the round trip by country before and after a
region change answers whether it helped:

```apl
['chalk-api-prod']
| where ['attributes.event'] == 'chalk_sfu.placed'
| summarize episodes=count() by caller=tostring(['attributes.caller_country']), region=tostring(['attributes.sfu_region'])
```

## Round trips behind the table

Measured 11 December 2026. "Production" is the median `call_stats` round trip of
the last 14 days of direct UDP media to the Singapore nodes. "Probe" is the median
TCP round trip from Globalping probes in that country to each DigitalOcean
region's Spaces endpoint, which runs in the same data centre as its Droplets.

| Caller            | Production to sgp1 | Probe to sgp1 | Probe to fra1 | Probe to blr1 | Nearest region  |
| ----------------- | ------------------ | ------------- | ------------- | ------------- | --------------- |
| Pakistan (PK)     | 85 ms (626 people) | 106 ms        | 144 ms        | 150 ms        | sgp1            |
| UAE (AE)          | 89 ms (60 people)  | 84 ms         | 124 ms        | 147 ms        | sgp1            |
| Oman (OM)         | 81 ms (4 people)   | 77 ms         | 122 ms        | 127 ms        | sgp1            |
| Bahrain (BH)      |                    | 93 ms         | 94 ms         | 258 ms        | sgp1 (tie)      |
| Saudi Arabia (SA) | 212 ms (53 people) | 268 ms        | 85 ms         | 181 ms        | fra1            |
| Kuwait (KW)       | 220 ms (1 person)  | 158 ms        | 104 ms        | 220 ms        | fra1            |
| Qatar (QA)        |                    | 179 ms        | 95 ms         | 58 ms         | blr1, then fra1 |
| Egypt (EG)        | 286 ms (4 people)  | 212 ms        | 58 ms         | 187 ms        | fra1            |
| Turkey (TR)       |                    | 191 ms        | 50 ms         | 238 ms        | fra1            |
| UK (GB)           |                    | 177 ms        | 21 ms         | 156 ms        | fra1            |
| US                | 192 ms             | 232 ms        | 123 ms        | 256 ms        | fra1            |
| India (IN)        | 82 ms (34 people)  | 47 ms         | 166 ms        | 15 ms         | blr1, then sgp1 |
| Bangladesh (BD)   |                    | 51 ms         | 170 ms        | 51 ms         | sgp1 or blr1    |

Each probe cell is the median of three probes (one in Kuwait and Qatar, two in Oman), six TCP pings each. Jordan had no probe; it follows Saudi Arabia. The UAE, Oman and Bahrain stay in Singapore: both the probes and production show them 35 to 40 ms faster there than in Frankfurt, so moving them would make their calls worse.

## Standing nodes the window controller keeps

A static standing node is upgraded in place, so a release that moves the SFU
either waits for its classes to end or cuts them. The window controller can keep
the standing nodes instead, one per region, and replace each blue/green: the new
node serves before the old one stops taking Episodes, and the old one keeps every
class it already holds until that class ends.

`CHALK_SFU_STANDING_REGIONS` in the controller's settings names the regions and
the VPC each region's nodes join, `sgp1=<VPC UUID>,fra1=<VPC UUID>`. In each
region the controller keeps one standing node serving from the pinned window
snapshot, whatever the demand. A standing node is a window node with a region
(`sfu_window_nodes.region` and `standing`), so it gets the window node's capture
worker identity, firewall tag and delete guard, and the API places on it by its
region exactly as on a static node, ahead of any demand window node.

When a release pins a new snapshot, every standing node becomes stale
(`revision`), and the same happens to one that reaches
`sfufleet.MaxWindowNodeAge` (six days, a day before its capture worker's
identity expires), or stops answering for a minute. Then, per region:

1. The controller creates a replacement from the pinned snapshot in the same
   region, VPC and size, with a fresh capture worker identity. The stale node
   keeps taking new Episodes meanwhile, so a region never goes dark.
2. Once the replacement's `/readyz` admits Episodes, the controller drains the
   stale node in its journal (`sfu_window.drain`, `reason=replaced`, or `lost`
   for one that stopped answering). The journal fence stops new bindings to it;
   its live Episodes, their late joiners and their media stay on it.
3. When the node has no live Episode, no capture that still holds a lease (the
   worker beside it is still sealing the last bundle), zero allocations and zero
   cleanup debt on the same boot, the controller deletes the Droplet and revokes
   its capture worker in the same transaction that marks it deleted.

A replacement that never becomes ready is deleted at the 20-minute boot timeout
(`sfu_window.boot_timeout`), the stale node keeps serving, and the next pass
tries again, so a bad image costs a log line and a few cents, never a call.
Retiring the controller (`CHALK_SFU_WINDOW_MODE=retire`) creates no standing
node and leaves the ones that serve; removing a region from the setting drains
its node. Any node alive past seven days logs `sfu_window.overdue` every hour:
a drain that never ends or a Droplet the journal lost track of.

Standing nodes have their own cap (four per region: the serving node, its
replacement and two still draining), never count against the 20 demand nodes,
and stay out of the demand node-hour budget. One `s-2vcpu-2gb` node per region
costs about $19 a month; the overlap during a replacement lasts as long as the
old node's longest class.

Promote needs nothing else from the operator. Its `sfu-window-image` job
rebuilds the snapshot when the release moves the SFU, copies it to the
controller's demand regions (`CHALK_SFU_WINDOW_REGION` and
`CHALK_SFU_WINDOW_EXTRA_REGIONS`) and every standing region
(`infrastructure/sfu/window-image transfer`) before pinning it, and also copies
an already pinned snapshot to a region added since it was built.
The controller refuses to start while the pinned snapshot is missing from a
region, so the release fails rather than strand a region. A release that moves
the SFU no longer waits for or interrupts any class on a controller-kept node.
The live-call guard (`allow_live_calls`) still applies to static nodes, whose
restart cuts sound and video (`docs/managed-release.md`).

### Moving from static standing nodes

1. Copy the pinned snapshot to every region first:
   `infrastructure/sfu/window-image transfer production <snapshot ID> sgp1 fra1`.
2. Add `CHALK_SFU_STANDING_REGIONS` to the controller's SecureString and ship a
   managed release. Each region gets a standing node beside its static one;
   check `sfu_window.standing_start` and that each serves.
3. Drain the static nodes with `POST /v1/drain`, wait for zero `allocations` and
   `cleanupDebt`, and remove them as in steps 4 and 5 of the next section. With
   none left, set the bundle's `nodes` to the single line `none` (so
   `sfu_nodes.py` deploys nothing and an empty or truncated list still fails),
   leave `CHALK_SFU_NODES` empty in both SecureStrings, and set
   `CHALK_SFU_HOME_REGION=sgp1` in `api.env`: a caller with no country is then
   placed in the home region, as it was near the first static node before.

Rolling back is the same in reverse: bring a static node back and list it, then
remove the region from `CHALK_SFU_STANDING_REGIONS` and ship a release; its
controller-kept node drains and is deleted once its classes end.

## Moving a standing node to another region

A region change replaces the Droplet: the SFU provider refuses to move a live
node, and protection blocks replacing it in place. Move a node by adding the new
one before removing the old, so the pool never shrinks and no live call moves.

1. Create the new node from its own stack with `region` set in its inputs: run
   `pnpm infra bootstrap <stack> production` with
   `CHALK_SFU_PRODUCTION_BOOTSTRAP=approved` set. Then deploy the SFU to it with
   `infrastructure/sfu/deploy production <address>`. When colocated capture is on,
   first add the line `<address> <node ID>` to the bundle's `nodes`: the deploy
   reads the node's ID from it to issue and install its capture worker identity.
   A brand-new node has no SFU yet, so
   `scripts/releases/sfu_nodes.py` cannot take it: it reads `/readyz` first and
   fails. After the deploy, check `/readyz` shows `draining: false` and no
   `host.admissionReason`.
2. Add the new node's `<address> <node ID>` line to the deploy bundle's `nodes`
   (last) if step 1 did not, add its host key to `known_hosts`, and run
   `infrastructure/sfu/ci-secret publish production`, so releases upgrade it and
   its capture worker. Add it to `CHALK_SFU_NODES` under a new node ID with its
   region in both SSM SecureStrings that hold the list (`api.env` and
   `sfu-window-controller/controller.env` under the production parameter prefix),
   keep the old node listed, and ship a managed release (Promote). The API reads
   the list only when a release with a different release ID deploys, so
   re-running the active release or restarting the API by hand changes nothing.
   A failed Promote rolls back to the exact earlier SSM versions.
3. Open a test Episode from a country the new region serves and check its
   `chalk_sfu.placed` row and that a second person receives media.
4. Drain the old node with `POST /v1/drain` through the operator tunnel, as
   `deploy` does. It keeps its live calls and takes no new ones; wait until its
   `/readyz` shows zero `allocations` and `cleanupDebt`. Keep it in
   `CHALK_SFU_NODES` until then: an Episode bound to a node the API no longer
   lists cannot reach it.
5. Remove the old node from the bundle first (`nodes` and `known_hosts`, then
   `ci-secret publish production`), then from both SSM values, and ship a managed
   release. A draining node still in the bundle is treated as behind, so the next
   release's node deploy reopens it. Once the live API no longer lists the node and
   it shows zero `allocations` and `cleanupDebt`, destroy its Droplet and firewall
   through its stack.

The registry row of a new node's stack stays `seeded: false` until the drift role's
state policy covers its stage partition: marking it seeded adds it to the daily drift
check, and the role cannot read a stage it was not granted.

Rollback before step 5 is writing the earlier SSM versions back (SSM parameter
history keeps them), shipping a release, and undraining the old node with
`POST /v1/undrain`. After step 5 it is the same procedure in reverse.
