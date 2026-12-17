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
hosted, so those Episodes carry no country.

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
first node in `CHALK_SFU_NODES`, the fleet's home region. Keep the region most
calls come from first.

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
`fra1`, not `sgp1`. Every extra region needs a standing node in
`CHALK_SFU_NODES`, and the controller refuses to start without one: a refused
call names the nearest region a node runs in, so a region with no node would
never be named. `MaxWindowNodes` and the node-hour budget still cap the whole
fleet, and regions short of room take the free slots in turn. Each window node
records its region, and placement ranks it there.

Every region boots the one pinned snapshot ID. A DigitalOcean image transfer
copies a snapshot to another region under the same ID, and each copy is billed
as snapshot storage there (a few GiB, well under a dollar a month).

To add a region:

1. Create the VPC in the region, or take its default one. The window firewall
   follows the window tags, so it covers the new region's nodes as they start.
2. Add `CHALK_SFU_WINDOW_EXTRA_REGIONS` to the controller's SecureString
   (`sfu-window-controller/controller.env` under the production parameter
   prefix), then run
   `python3 scripts/releases/sfu_window.py replicate --parameter <that name>`
   with `doctl` signed in to the account, which transfers the pinned snapshot to
   the new region. From then on every Promote pin transfers each new snapshot
   before pinning it.
3. Ship a managed release so the controller reads the settings. Its first plan
   line logs `regions` with each region's new nodes.

To remove a region, or before rolling the controller back to a release from
before regions, wait until the region has no window node (set
`CHALK_SFU_WINDOW_MODE=retire` and ship to drain every window node), then drop
it from the setting. A controller that is not configured for a node's region
cannot inspect or delete that node, so it reports the node on every pass until
it is gone. The database change is additive: an older API or controller ignores
the region columns, and rows it writes read as the home region.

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
