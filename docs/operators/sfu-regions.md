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
routes a person's own device calls: public Space create, arrival, arrival status
and access refresh. A Tenant's server calls `createEpisode` from wherever it is
hosted, a booking cron say, so its country says nothing about where the class is.

So an Episode a Tenant's server creates is placed twice:

1. At create it is placed provisionally, as a caller of no country, in the fleet's
   home region, and a row in `episode_first_join_placements` marks it. The
   provisional node holds the class, so capacity, the window controller and
   recording see it exactly as before.
2. The first call that resolves the Episode's media settles it, before any SFU
   session exists. When that call comes from a person's device (a public invite
   arrival) and a region nearer them has room for the whole class, the binding
   moves there through the same generation-fenced move a recovery uses, and the
   provisional node owes a retire. Otherwise it stays. The claim of the mark and
   the move are one statement, so two people joining first at once both get one
   placement, and once claimed nothing moves the class.

A session lives on one node, so a class never moves once one exists. An admission
or access grant a Tenant's server makes creates the session on the provisional
node, so its call claims the placement where it is: a class whose people are
admitted by their Tenant's server stays in the home region. An Episode a person's
device creates (a public Space) is placed near them at once and never moves.

`nearestRegions` in
[`apps/api/internal/adapters/chalksfu/region_preference.go`](../../apps/api/internal/adapters/chalksfu/region_preference.go)
lists, for each country, regions from the lowest round trip to the highest.
Placement tries the caller's nearest configured region first and falls back
region by region:

1. A node in the nearest region with room for the whole class wins, by the usual
   fit rule within that region.
2. When no node there has room for the whole class, or every node there is full,
   draining, guarded or silent, the next region in the list is tried, then any
   region the list leaves out, then nodes with no region (window nodes).
3. Only when no node anywhere holds the whole class does the class start where its
   first join fits, again nearest first. A full region therefore never refuses a
   call that another region has room for.

A caller with no country, or a country missing from the table, counts as near the
first node in `CHALK_SFU_NODES`, the fleet's home region. Keep the region most
calls come from first.

Window nodes have no region yet: the window controller opens them in
`CHALK_SFU_WINDOW_REGION`, and placement uses them only after every standing node.

## Watching it

Every placed Episode logs `chalk_sfu.placed` with `node`, `sfu_region`,
`caller_country` and `placed_at`: `create` for a device's Episode,
`create_provisional` for a server's, and `first_join` when its first participant
settles it. A `first_join` row also carries `provisional_node`,
`provisional_region` and `moved`. The regional hit rate is the share of rows whose `sfu_region`
is the first configured region in that country's list. Client `call_stats` rows
carry `country` and `rtt_ms`, so the round trip by country before and after a
region change answers whether it helped:

```apl
['chalk-api-prod']
| where ['attributes.event'] == 'chalk_sfu.placed'
| where ['attributes.placed_at'] != 'create_provisional'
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
