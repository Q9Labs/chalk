# Chalk SFU on-call runbook

This runbook covers the production Chalk SFU node (`chalk_sfu`): what each alert means, how to check it, and the fix. Real addresses, instance ids and webhook URLs stay in private configuration and 1Password, never here. Operator access to a node is by SSH key and the deploy tunnel (see [Chalk SFU nodes](../../sfu/README.md)); `<env>` below is `production` or `staging`.

## Where alerts come from and where they go

- **Node down** reaches Discord and Oncall through the Axiom `sfu-readiness` branch (reason `unreachable`: at least 4 unhealthy minute samples in 5 minutes, latest still unhealthy, because the API host cannot read `/readyz`). The DigitalOcean ping check `chalk-sfu-<env>-ping` (fails from every region for 2 minutes) is the second, independent signal and reaches Discord only.
- **CPU, memory or disk high** (DigitalOcean policies `chalk-sfu-<env>: ...`: CPU or memory above 85%, disk above 80%, for 5 minutes) reaches Discord only. A busy host that still answers `/readyz` pages Oncall only once the node closes admission itself (`admission_cpu_busy` and the other admission reasons).
- **Node refusing calls or near its packet budget** is the same `sfu-readiness` branch, from the collector's `/readyz` probe.
- **Join failures on `chalk_sfu`** (an accepted `join_failed` or `media_start_failed` report with provider `chalk_sfu`, one alert per Episode and failure), **recording failed or stranded** (`recording` and `recording-stop` branches) **placement refusal** (`sfu-overflow` branch, any API-side `chalk_sfu.overflow` event in the last 2 minutes; the node's own events are `sfu.*`), **node full** (`sfu-node-full` branch, any `sfu.admission.refused` with reason `node_full` for a joining Participant in the last 2 minutes), **node too old** (`sfu-node-too-old` branch, the API took a node out of placement for `node_protocol_too_old` in the last 5 minutes) and **window build skew** (`sfu-window-revision` branch, SFU nodes reported more than one build in at least 8 of the last 10 minutes) all reach Discord and Oncall through Axiom.

Why the split: DigitalOcean accepts only Slack-format webhooks and answers HTTP 500 to the Oncall URL, so its alerts have no Oncall path. The Axiom plan allows 3 monitors, so every Axiom rule is a branch of a grouped monitor. `provision.py` expects one existing custom-webhook notifier and attaches it to the monitors it reconciles. A forwarder (a small Cloudflare Worker re-posting DigitalOcean's Slack-format POST to Oncall and Discord) would close the gap but is not built; until then the readiness probe is how Oncall hears of a down node. If the collector probe is ever turned off, the `sfu-readiness` branch has no data and node health reaches the team only through DigitalOcean's Discord alerts.

DigitalOcean to Discord was proved at the Discord API only (DigitalOcean's own POST and the rendering in a Discord client were not observed). Set the DigitalOcean side with `do-monitoring.sh <env> plan|apply|remove` and the Axiom side with `provision.py`; `remove` deletes everything the script made.

## The readiness probe on the production host

The collector's `/readyz` probe is on for the production node. It runs every minute as part of `chalk-alert-state.service`, which runs as the `chalk` user with `/run/chalk/env/api.env` and, when present, `/etc/chalk-alerts/collector.env`. The variables and what the probe reports are in [Chalk SFU readiness](README.md#chalk-sfu-readiness). Use the steps below to enable it on a new host, to renew its certificate copies, or to see how it was set up. Run them as root on the API host (by SSM or SSH).

The probe needs the API's mutual-TLS client certificate, key and CA. On the production host the API reads them from podman secrets mounted only inside its container, so there are no readable host files. Step 2 copies them out of the `chalk` user's podman secret store into `/etc/chalk-alerts/sfu/`. The directories and files belong to root, so a compromised collector cannot change its own settings: `/etc/chalk-alerts` is `root:root 0755`, the `sfu` directory `root:chalk 0750`, and the files `root:chalk 0440`. No value is printed.

1. Install a collector build that knows the probe, and keep the old one for the undo. The count of `CHALK_ALERT_SFU_READY_URL` in the binary must be at least 1. Build as in the README, copy the file to the host, check its `sha256sum` against the one you built, then:

   ```sh
   cp -p /opt/chalk-alerts/collector /opt/chalk-alerts/collector.before-sfu-probe
   install -m 0755 collector.new /opt/chalk-alerts/collector
   grep -a -c CHALK_ALERT_SFU_READY_URL /opt/chalk-alerts/collector
   ```

2. Copy the three files out of the podman secrets. The script finds each secret by the path the API's quadlet mounts it at, writes to a new file first and replaces the old copy only when the whole read worked, so a failed read leaves the working copy in place. It is safe to run again (see Renewal).

   ```sh
   set -euo pipefail
   unitf=/home/chalk/.config/containers/systemd/chalk-api.container
   api=/run/chalk/env/api.env
   val() { sed -n "s/^$1=//p" "$api" | head -1; }
   install -d -m 0755 -o root -g root /etc/chalk-alerts
   install -d -m 0750 -o root -g chalk /etc/chalk-alerts/sfu
   for var in CHALK_SFU_CA_FILE CHALK_SFU_CLIENT_CERT_FILE CHALK_SFU_CLIENT_KEY_FILE; do
     path="$(val $var)"; [ -n "$path" ] || { echo "missing $var"; exit 1; }
     name="$(grep -E "^Secret=[^,]+,.*target=${path}(,|\$)" "$unitf" | sed -E 's/^Secret=([^,]+),.*/\1/' | head -1)"
     [ -n "$name" ] || { echo "no secret mounted at the path of $var"; exit 1; }
     dest="/etc/chalk-alerts/sfu/$(basename "$path")"
     ( umask 077; runuser -u chalk -- env XDG_RUNTIME_DIR=/run/user/$(id -u chalk) podman secret inspect --showsecret --format '{{.SecretData}}' "$name" >"$dest.new" )
     [ -s "$dest.new" ] || { rm -f "$dest.new"; echo "empty secret for $var"; exit 1; }
     chown root:chalk "$dest.new"; chmod 0440 "$dest.new"; mv -f "$dest.new" "$dest"
   done
   ```

   Check the copies: `openssl x509 -in <file> -noout -enddate` for the certificate and the CA, and `openssl pkey -in <file> -noout` for the key.

3. Add the settings, once. The script does nothing if the probe is already set, so a repeat never adds a second line or overwrites the backup of the pre-probe file.

   ```sh
   set -euo pipefail
   api=/run/chalk/env/api.env
   env_file=/etc/chalk-alerts/collector.env
   val() { sed -n "s/^$1=//p" "$api" | head -1; }
   if grep -q '^CHALK_ALERT_SFU_READY_URL=' "$env_file" 2>/dev/null; then echo "probe already set"; exit 0; fi
   node="$(val CHALK_SFU_NODES | cut -d, -f1 | cut -d= -f2-)"
   server_name="$(val CHALK_SFU_SERVER_NAME)"
   [ -n "$node" ] && [ -n "$server_name" ] || { echo "missing node or server name"; exit 1; }
   if [ -e "$env_file" ] && [ ! -e "$env_file.before-sfu-probe" ]; then cp -p "$env_file" "$env_file.before-sfu-probe"; fi
   umask 027
   {
     echo "CHALK_ALERT_SFU_READY_URL=${node}/readyz"
     echo "CHALK_ALERT_SFU_SERVER_NAME=${server_name}"
     echo "CHALK_ALERT_SFU_CA=/etc/chalk-alerts/sfu/$(basename "$(val CHALK_SFU_CA_FILE)")"
     echo "CHALK_ALERT_SFU_CLIENT_CERT=/etc/chalk-alerts/sfu/$(basename "$(val CHALK_SFU_CLIENT_CERT_FILE)")"
     echo "CHALK_ALERT_SFU_CLIENT_KEY=/etc/chalk-alerts/sfu/$(basename "$(val CHALK_SFU_CLIENT_KEY_FILE)")"
   } >>"$env_file"
   chown root:chalk "$env_file"; chmod 0640 "$env_file"
   ```

4. Run the collector once and read one `sfu-readiness` row with value 0:

   ```sh
   systemctl start chalk-alert-state.service && journalctl -u chalk-alert-state.service -n 15 --no-pager
   ```

   Then look for `chalk_alert_rule == 'sfu-readiness'` rows in the log dataset (Axiom). Do not turn the probe on while a deploy has the node draining: the probe would report `draining` and pages after 4 minutes.

**Renewal.** The copies in `/etc/chalk-alerts/sfu/` do not follow the API's secrets. When the API's client certificate or CA is renewed, run step 2 and then step 4. Do not run step 3 again: the settings point at the same file names. A stale copy often still handshakes until the node's trust changes, so it can look fine and then show as `tls_config` or `unreachable` and page after 4 minutes; renew the copies in the same change as the certificate.

**Undo.** Restore the previous binary and settings, move the copies away and run the service once. The rows stop and the branch goes idle on its own. The backup of the pre-probe settings exists only if the file existed before step 3, and it is never overwritten by a repeat:

```sh
cd /opt/chalk-alerts && cp -p collector.before-sfu-probe collector
if [ -f /etc/chalk-alerts/collector.env.before-sfu-probe ]; then cp -p /etc/chalk-alerts/collector.env.before-sfu-probe /etc/chalk-alerts/collector.env; else mv /etc/chalk-alerts/collector.env /etc/chalk-alerts/collector.env.removed-by-undo; fi
mv /etc/chalk-alerts/sfu /etc/chalk-alerts/sfu.removed-by-undo
systemctl start chalk-alert-state.service
```

To stop only the probe and keep the new binary, comment out `CHALK_ALERT_SFU_READY_URL` in `/etc/chalk-alerts/collector.env` and run the service once.

## Drill an alert without paging Oncall

Production log rows that a drill injects must carry `attributes.alert_drill=true`. The `sfu-overflow` rule ignores rows with that mark and still counts every unmarked `chalk_sfu.overflow` line, so a drill never starts a real Oncall run. To prove the route to Oncall, post a payload with `"drill": true` to the Oncall webhook: the Oncall skill then runs every step and changes nothing. To prove a rule's query, run it in Axiom over a widened window; a query cannot fire an alert.

## Per-alert guide

### Node down

**Meaning.** The node does not answer ping from DigitalOcean's probes in Asia, Europe and the US for 2 minutes. Live classes on it have dropped or will drop. New classes start on a healthy fleet node, or are refused if none is ready.

**Check.**

1. Open the Droplet in the DigitalOcean console, or run `doctl compute droplet get <droplet-id>`, and read its status.
2. Read `/readyz` over the mutual-TLS control port with the operator certificate (the last step of every `deploy` run does the same through an SSH tunnel).
3. Try SSH with the operator key. A failed ping with a working SSH login means only ICMP or the cloud firewall changed.

**Fix.**

1. Droplet powered off or locked: power it on from the console.
2. Droplet on but the service stopped: `ssh root@<address> systemctl --user -M chalk-sfu@ restart chalk-sfu`, then check `/readyz`.
3. Droplet gone or not recoverable: rebuild (see [Rebuild a node](#rebuild-a-node)). Use `deploy <env> <address> --force` when live calls remain: without `--force`, deploy waits up to an hour for the node to drain.
4. After recovery, guests rejoin (see [Rejoin steps](#rejoin-steps)).

### CPU, memory or disk high

**Meaning.** The node is near the limit where it closes admission itself (the host guard closes at 90% busy CPU). Calls already running keep working; new Episodes start to overflow.

**Check.** Read the DigitalOcean graphs for the Droplet. On the node, `top` and `journalctl _SYSTEMD_USER_UNIT=chalk-sfu.service -n 200` show the media telemetry lines. `/readyz` answers 200 even when the host guard has closed admission; the body field `host.admissionReason` names the reason (`cpu_steal`, `cpu_busy`, `scheduler_latency`, `pacer_drops` or `udp_buffer_errors`) and is absent while the node admits new Episodes.

**Fix.** If the load is real classes, nothing breaks; plan capacity before the next class (a larger Droplet needs a rebuild, a second node needs a `CHALK_SFU_NODES` change). If one process runs away, restart the service. If disk is full, remove old journal files with `journalctl --vacuum-size=200M` and unused container images with `runuser -u chalk-sfu -- podman image prune`.

### Node unreachable, refusing calls, or near its packet budget (`sfu-readiness`)

**Meaning.** The alert text names the latest readiness reason:

| Reason                                                                     | Meaning                                                                    | First check                                                   |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `unreachable`                                                              | The API host could not connect, handshake or finish `/readyz` in 5 seconds | Node down checklist above                                     |
| `tls_config`                                                               | A certificate, key or CA file for the probe is missing or invalid          | Collector environment and cert files                          |
| `draining`                                                                 | The node answers 503 because it is draining for a deploy                   | A deploy is running or crashed                                |
| `http_status`, `invalid_response`                                          | The node answers, but not with a valid ready response                      | Node journal; wrong build                                     |
| `admission_cpu_steal`, `admission_cpu_busy`, `admission_scheduler_latency` | The node closed admission itself because the host is overloaded            | CPU graph; noisy neighbour on the host                        |
| `admission_pacer_drops`                                                    | The packet pacer drops packets: the node cannot send media fast enough     | CPU graph; packet rate on `/readyz`                           |
| `admission_udp_buffer_errors`                                              | The kernel drops UDP packets: socket buffers are too small or full         | `grep Udp /proc/net/snmp` on the node (`RcvbufErrors` rising) |
| `packet_budget`                                                            | The node really forwards at least 90% of its packet budget                 | `actualPackets` against `admitPackets` on `/readyz`           |

**Fix.** The packet and admission reasons clear on their own when load falls. If they stay, restart the service during a quiet minute; if the host itself is overloaded, move future classes to a second node (add it to `CHALK_SFU_NODES`) or stop new Episodes with the kill switch, and see the kill-switch section below.

### Join failures on `chalk_sfu`

**Meaning.** A participant could not join or start media on the Chalk SFU, and the SDK sent a `join_failed` report. The alert names the Tenant, Episode and provider.

**Check.** Search the API log dataset for the Episode id from the alert (`| search "<episode-id>"`). Two sets of events explain a join, and they have different names. The API writes `chalk_sfu.*` events (`chalk_sfu.client_refused`, `chalk_sfu.overflow`, `chalk_sfu.recovery`) with `service.name` of the API. The node writes `sfu.*` events with `service.name=chalk-sfu`, in the same dataset, joined by `episode_id` and `connection_id`. For a join that failed, read `sfu.session.refused`, `sfu.negotiation.failed` and `sfu.control.failed` first, then the `outcome` of `sfu.session.closed` (`never_connected` means the media path never opened, so the cause is the network or a blocked UDP port, not the node; see [Follow one Participant through the Chalk SFU](../../../docs/observability.md#follow-one-participant-through-the-chalk-sfu)). Read the node's `/readyz` for the same minute. The node's journal is still needed for error text, which the export leaves out.

**Fix.** One participant with one report is usually the participant's network. Several Episodes in minutes is the node. Restart the service, and if joins keep failing, pause new Episodes with the kill switch below; live Episodes stay on the node.

### Recording failed or stranded

**Meaning.** A Recording Capture failed in the last 15 minutes, or Sync still reports the Recording as `stopping` more than 2 minutes after capture finished. There may be no complete video for that class.

**Check.** Find the Episode id in the alert and search for it in the API log dataset. Check that `CHALK_SFU_CAPTURE_ENABLED` is on, that the recorder fleet is up, and that the node's `/readyz` answers (capture pulls media from the node).

**Fix.** If the node is healthy, retry the stop or export from the dashboard. If the node was down during the class, tell the customer that a complete video cannot be promised, and check whether any retained source can be recovered.

### Placement refusal

**Meaning.** A new class did not start on the Chalk SFU. The fleet refused placement. The `placement_reason` tells why (for example `overflow_no_room`, `overflow_node_protocol_too_old`, host guard closed, draining or silent).

**Check.** Read the reason in the alert, then `/readyz` for `host.admissionReason`, `draining`, `protocol`, `packetBudget` and `reservedPackets`. A `protocol_too_old` reason means the node runs a build older than the API sends: deploy the node.

**Fix.** Fix the reason: restart or rebuild the node, deploy the matching build, or add capacity. The alert closes two minutes after the last overflow event.

### Node full

**Meaning.** A node refused a Participant joining a class already placed on it, because it was really forwarding close to its packet budget or its classes were charged 1.5 times it (`sfu.admission.refused`, `reason=node_full`, with the Participant), or because it had all the sessions its size allows open (`maxSessions` in [node.json](../../../features/media/sfu/internal/config/node.json)) (`reason=sessions`). The API answers that join `media.capacity_wait` with a 15 s Retry-After, so the person's app shows the call getting ready and asks again for up to three minutes; they join only if room frees on that node, because a running class never moves. Placement sizes each class by its booking, or four Participants when unbooked, holds a booked class's size on the node, and puts an unbooked class on the standing node with the most room, and a running class may grow past the budget while the node forwards little, so `reservedPackets` above `packetBudget` is normal and only stops new classes. On 8 Dec 2026, before placement held a class's size, classes of 8, 6 and 3 started together and their nodes turned people away 190 times across 13 separate minutes. A recorder's capture session (Participant `capture:<recording>`) refused a track does not page either, since no person was turned away. A placement hold the node refuses carries no Participant and does not page: the API places the class where its first join fits and the window controller adds room.

**Check.** Search the API log dataset for `sfu.admission.refused` with `reason=node_full` or `reason=sessions` and note the reason and the Episodes. Read the node's `/readyz` for `sessions`, `heldSessions`, `maxSessions`, `packetBudget`, `reservedPackets`, `actualPackets`, `admitPackets` and `episodePackets`, then the window controller's `event=sfu_window.plan` lines for `new_nodes` and `shortfall_packets`, and the API's `chalk_sfu.placement_short` lines.

**Fix.** New window nodes take new classes only; they never relieve a running class on the full node. If the controller is budget-limited or failing, raise its budget or fix it. The packet charges fill a node before its sessions do, so a node out of sessions points at sessions that do not close: compare `sessions` with the people and recorders really on it. New classes already go to another node, and only sessions closing frees a place there. If a booking is far below the real class size, correct the booking so the next class is placed at its real size. The alert closes two minutes after the last refusal.

### Node too old

**Meaning.** The API probed a node and its wire protocol is below the one the API sends, so the API stopped placing new Episodes on it (log line `chalk sfu node is out of placement`, `reason=node_protocol_too_old`, with the node, its `protocol`, the API's `minProtocol` and the node's `revision`). A node that old refuses what the new API or SDK sends: the 23 Nov listen-only failure was a node built before #1514, which answered a receive-only offer with `400 invalid_request`. The line is written once when the node's verdict changes, so the alert fires as soon as an API release (or a node restart onto an old build) meets the node, and clears after five minutes. `sfu-overflow` with `overflow_node_protocol_too_old` is the sustained signal while Episodes keep being refused.

**Check.** Read the node and `protocol` on the log line, then the node's `/readyz` through the deploy tunnel for `protocol` and `revision`. An Episode already bound to that node is not protected by the placement guard and may still fail calls.

**Fix.** Deploy the node from the release commit (`deploy <env> <address>` builds at the checkout's `HEAD`): nodes run the new build before the API does ([upgrade order](../../sfu/README.md#upgrade-order)). Raise `WireProtocol` in the change that makes the SFU refuse something the API or SDK sends ([protocol](../../../features/media/sfu/protocol/protocol.go)), so placement refuses the old node on its own and this alert has something to say.

### Window build skew

**Meaning.** The Chalk SFU nodes writing logs reported more than one build (`service.version`) in most minutes of the last ten. A window node boots from a DigitalOcean snapshot built at one commit (`CHALK_SFU_WINDOW_SNAPSHOT_ID` and `CHALK_SFU_WINDOW_REVISION` in the window controller's settings), and Promote's `sfu-window-image` job rebuilds and pins it when a release ships SFU source the pinned build lacks. With that job off (`CHALK_SFU_WINDOW_IMAGE_RELEASE`), failed, or skipped by a hotfix, every window node the controller starts runs the old build, and the classes placed on it miss every media fix since. On 7 Dec 2026, before the job existed, both window nodes ran the 25 Nov build `fc816824` while the standing node ran `1030545b`. A rolling deploy mixes builds for a minute or two per node, which is why the rule waits for 8 of 10 minutes.

**Check.** Group `chalk-sfu` rows in the API log dataset by `service.version` and `service.instance.id` over the last hour: the standing nodes carry the release commit, window nodes the snapshot's. The controller's `SFU window node draining` lines (`event=sfu_window.drain`) name each drained node with `reason` (`excess`, `revision`, `protocol` or `packet_budget`), `node_revision` and `controller_revision`. A node whose build differs from `CHALK_SFU_WINDOW_REVISION` drains as soon as the controller probes it; a node that matches the controller but not the standing fleet serves on, which is the case this alert exists for.

Two builds that both carry the release's SFU source (a standing node left on an earlier commit because its SFU code did not change, and a snapshot built at the release) differ only outside `features/media/sfu`; that skew clears at the next release that moves the SFU.

**Fix.** Read Promote's `sfu-window-image` job for the last release. If it failed or was off, build a snapshot at the release commit with `window-image build production --revision <sha> ...`, check it with `window-image verify`, then pin it with `scripts/releases/sfu_window.py pin`, which writes `CHALK_SFU_WINDOW_SNAPSHOT_ID` and `CHALK_SFU_WINDOW_REVISION` and nothing else ([scheduled capacity](../../../docs/operators/sfu-window-capacity.md)), and deploy so the controller reads them. Nodes already running keep their build until they drain; the controller drains them on its next probe once its revision changes.

## Rejoin steps

A node that restarts or is rebuilt with the same node id keeps its name in the Episodes bound to it. Calls on the old process are gone, but the Episode can run again on the node.

1. Check `/readyz` is 200 with `draining: false` and no `host.admissionReason` field. A 200 alone does not mean the node admits new Episodes.
2. If the node address changed, update `CHALK_SFU_NODES` in the API's private settings and restart the API. Keep the node id the same.
3. Ask participants to reload the class page. The SDK asks the API for a new grant and joins the node again.
4. Open one new Episode as a test and check a second participant receives media. `features/media/sfu/tests` has `TestLiveSmoke`, which does the same end to end against a node through the deploy tunnel.

## Rebuild a node

Order: create the Droplet from the cloud-init template, wait for the bootstrap marker, run `deploy <env> <address>`, check `/readyz`, point the API at the node, run the smoke test ([Chalk SFU nodes](../../sfu/README.md)). Plan on roughly 10 minutes including finding the operator and updating `CHALK_SFU_NODES`.

Do not turn on weekly backups or snapshots. The node holds no state of its own (certificates are in 1Password and the private directory, image and config come from deploy), so a rebuild is quicker than restoring a stale image.

## What guests see when the media node restarts or reboots

Neither guest has to reload or rejoin by hand, the roster stays intact and no error code appears (measured once on staging with two live guests, so read the times as an order of magnitude).

1. **Process restart.** Video and audio freeze, each guest shows `reconnecting`, then `live`, in about 15 seconds. Tell the class to wait; do not ask guests to reload, since a reload only adds its own join time.
2. **Host reboot.** The same sequence takes under a minute. Outages longer than that were not tested, so if the node is still down after 2 minutes treat it as Node down, and ask guests who stay frozen to reload.

## After a host resize or deploy

After a host resize or deploy, run one throwaway two-guest proof before trusting the host. It creates one random-named Episode directly on the node, sends audio and video between two test participants, ends the Episode and checks the node returns to its earlier load. It prints `<env>-live-smoke: PASS` or `FAIL: <reason>`.

```sh
features/media/sfu/scripts/live-smoke production --confirm production
```

## Kill switch

Use `media-settings new-episodes --state off --operator <name> --reason <text>` to stop new Episodes without moving live Episodes.
