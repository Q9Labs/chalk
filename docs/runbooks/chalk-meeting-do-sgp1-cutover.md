# Move the production meeting node from AWS to DigitalOcean sgp1

This moves Chalk's production API and Sync from the AWS EC2 node (`t4g.small`, `ap-southeast-1`) to the [DigitalOcean meeting host](../../infrastructure/meeting-host/README.md) in `sgp1`. Both are in Singapore, so latency to PlanetScale, the SFUs and users stays the same. The runtime, release manifest, SSM document and controller are unchanged; only the host and its AWS identity move.

The cutover drops every live socket once, as every deploy already does, and the API is unavailable for the few minutes between stopping the AWS runtime and the DigitalOcean deploy turning healthy. Clients reconnect on their own. It cannot be gapless: Sync keeps live rooms in memory on one node and the API runs fleet reconcilers, so the two hosts must never serve at the same time. The departing host is fenced, not just stopped, so nothing on it restarts on a reboot. Nothing is lost: PlanetScale holds the application state, the recorder-control processes' host-local state moves with the runtime, and the AWS node stays intact for a fast rollback until the soak ends.

Run it in a quiet window (Singapore night), with no Release, Promote or Hotfix running or queued. Values in angle brackets come from the stack output, the AWS console or 1Password; never paste them into a ticket or this file. Run every command block from the repository root in bash, and treat a non-zero exit as a stop: the blocks chain their commands with `&&`, so a failed step never lets the next one run.

## 1. Preflight (days before)

1. **Operator access.** The operator's AWS profile needs `rolesanywhere:*` on the trust anchor and profile, `iam:UpdateAssumeRolePolicy`, `iam:UpdateRole` and `iam:PassRole` on the meeting node role, `iam:PutRolePolicy` on the deploy role, `ssm:CreateActivation`/`ssm:DeleteActivation`, and `s3:CreateBucket`, `s3:PutBucketPolicy` and `s3:DeleteBucket` for the handoff bucket. The operator also needs a DigitalOcean token that can update firewalls, SSH to the standing SFU nodes, and the SFU deploy settings under `~/.config/chalk-sfu/production`. Check before the window:

   ```sh
   aws rolesanywhere list-trust-anchors --region ap-southeast-1 && doctl compute firewall list --format Name --no-header
   ```

2. **A release the droplet can run.** The cutover redeploys the live release unchanged (classification `none`), so that release must already carry everything the droplet needs. Its manifest must list `linux/amd64` (the droplet is x86_64), its API image must be built from source that has the file-backed AWS credentials provider (an older API ignores `CHALK_AWS_CREDENTIALS_FILE` and cannot reach KMS or the renderer from DigitalOcean), its runtime must come from source with the credentials mount in the API Quadlet and controller, and it must not be entry-enforced. [`check-baseline`](../../infrastructure/meeting-host/handoff/check-baseline) runs every check on the stable manifest of the release live on AWS, prints each result, and exits non-zero unless all of them pass:

   ```sh
   git fetch origin master && infrastructure/meeting-host/handoff/check-baseline <release-manifest.json>
   ```

   If an architecture, API or runtime check fails, ship a release that rebuilds the API (and both images, if amd64 is missing) to the AWS node first, through the normal Release and Promote path, and let it serve for a day. On EC2 it behaves exactly as before, because without `CHALK_AWS_CREDENTIALS_FILE` the API uses the instance role. That release is the cutover baseline. The controller refuses an arm64-only manifest before touching anything, but nothing catches an old API image except this check.

   If the entry-enforcement check fails, stop: this runbook cannot move an entry-enforced release yet. Releases inherit `entry_enforcement` from their stable manifest, and the controller only runs an entry-enforced migration on a host whose own active release is an expanded rollback baseline. The droplet has no active release, so its first deploy would fail after AWS is fenced. Moving such a release needs a supported way to give the droplet that baseline first.

3. **PlanetScale access.** Confirm the production database has no IP allowlist, or add the droplet's `public_ip` (step 2.4) to it.

4. **Lower the recording-control TTL.** In Cloudflare DNS, set `recording-control.chalkmeet.com` (DNS only, not proxied) to a 60-second TTL a day ahead.

5. **Check for recorder control, and make the handoff bucket if it is on.** Recorder control is on when the baseline manifest names it:

   ```sh
   jq -e '.images.recorder_control' <release-manifest.json>
   ```

   If it is on, the recorder issuer and the capture and render fleet controllers keep state in three host-local Podman volumes, not in PlanetScale: the issuer's worker registrations and the two controllers' journals. The issuer only renews workers it registered, and a journal must only ever have one owner, so the cutover copies these volumes to the droplet after fencing AWS. The copy goes one way only: the AWS node keeps its own volumes untouched, and a rollback restarts it on them (section 5 explains what happens to workers created in between). They travel through a private, encrypted S3 bucket that only the meeting node role (both hosts) can use:

   ```sh
   aws s3api create-bucket --region ap-southeast-1 --bucket <handoff-bucket> --create-bucket-configuration LocationConstraint=ap-southeast-1 && aws s3api put-bucket-policy --bucket <handoff-bucket> --policy file://handoff-policy.json
   ```

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": { "AWS": "arn:aws:iam::<account>:role/chalk-production-meeting-node-20260722" },
         "Action": ["s3:PutObject", "s3:GetObject"],
         "Resource": "arn:aws:s3:::<handoff-bucket>/meeting-handoff/*"
       }
     ]
   }
   ```

   If recorder control is off, skip every recorder step below.

## 2. Build the host (no traffic yet)

1. **Make the CA.** On the operator machine, in a private temporary directory:

   ```sh
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out chalk-meeting-ca.crt -days 1825 -subj "/CN=Chalk production meeting host CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
   ```

2. **Bootstrap the stack.** Write the [inputs](../../infrastructure/meeting-host/README.md#inputs) with your own address in `ssh_addresses`, then:

   ```sh
   CHALK_INFRA_INPUTS=<inputs.json> CHALK_MEETING_HOST_PRODUCTION_BOOTSTRAP=approved pnpm infra bootstrap meeting-host production
   ```

   This starts the droplet's billing ($18/month). Mark the registry row seeded in a follow-up pull request.

3. **Wait for cloud-init.** `cloud-init status --wait` over SSH must end `status: done`, and `/var/lib/chalk-meeting-bootstrapped` must exist.

4. **Note the addresses.** From the stack output: `public_ip` is the droplet's own address, the source of every connection it makes (to the SFUs, PlanetScale and AWS), and `reserved_ip` is where recorder workers connect to it (recording-control and the API's worker listener).

5. **Issue the host certificate.** The key is made on the host and never leaves it, and both files stay in the root-only identity directory. On the host:

   ```sh
   sudo openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /etc/chalk/aws-identity/host.key -out /etc/chalk/aws-identity/host.csr -subj "/CN=chalk-production-meeting" && sudo chmod 0600 /etc/chalk/aws-identity/host.key && sudo cat /etc/chalk/aws-identity/host.csr
   ```

   Copy the printed request into `host.csr` on the operator machine and sign it there, then discard the CA key so the CA can never issue another identity:

   ```sh
   printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > leaf.ext && openssl x509 -req -in host.csr -CA chalk-meeting-ca.crt -CAkey ca.key -CAcreateserial -days 825 -sha256 -extfile leaf.ext -out host.crt && shred -u ca.key
   ```

   Install `host.crt` as `/etc/chalk/aws-identity/host.crt` on the host (mode 0644) and delete `host.csr` there.

6. **Let the role trust the host.** Add two statements to the meeting node role's trust policy, keep the EC2 statement, and raise its session limit to 12 hours. Both changes are additive; the EC2 node is unaffected.

   ```json
   {
     "Effect": "Allow",
     "Principal": { "Service": "rolesanywhere.amazonaws.com" },
     "Action": ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"],
     "Condition": {
       "ArnEquals": { "aws:SourceArn": "<trust_anchor_arn>" },
       "StringEquals": { "aws:PrincipalTag/x509Subject/CN": "chalk-production-meeting" }
     }
   },
   {
     "Effect": "Allow",
     "Principal": { "Service": "ssm.amazonaws.com" },
     "Action": "sts:AssumeRole",
     "Condition": { "StringEquals": { "aws:SourceAccount": "<account>" }, "ArnLike": { "aws:SourceArn": "arn:aws:ssm:ap-southeast-1:<account>:*" } }
   }
   ```

   ```sh
   aws iam update-assume-role-policy --role-name chalk-production-meeting-node-20260722 --policy-document file://trust.json && aws iam update-role --role-name chalk-production-meeting-node-20260722 --max-session-duration 43200
   ```

7. **Start the credential refresher.** On the host, write `/etc/chalk/aws-identity/identity.env` (mode 0600):

   ```ini
   CHALK_AWS_REGION=ap-southeast-1
   CHALK_AWS_TRUST_ANCHOR_ARN=<trust_anchor_arn>
   CHALK_AWS_PROFILE_ARN=<profile_arn>
   CHALK_AWS_ROLE_ARN=arn:aws:iam::<account>:role/chalk-production-meeting-node-20260722
   ```

   ```sh
   sudo systemctl start chalk-aws-credentials.service && sudo systemctl enable --now chalk-aws-credentials.timer && sudo journalctl -u chalk-aws-credentials.service -n 3 --no-pager && systemctl list-timers chalk-aws-credentials.timer --no-pager
   ```

   It must log `credentials refreshed until` a time about 12 hours ahead, and `/run/chalk/aws/credentials.json` must be mode 0400, owned by the chalk user's first subordinate UID plus 65531. The timer must be listed with its next run at most 15 minutes away; without it the first 12-hour session expires and every AWS call fails. Cloud-init already starts the timer, so `enable --now` only proves it.

8. **Register the SSM Agent.** From the operator machine, make a one-use activation that expires in an hour:

   ```sh
   aws ssm create-activation --region ap-southeast-1 --iam-role chalk-production-meeting-node-20260722 --registration-limit 1 --expiration-date "$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)" --default-instance-name chalk-meeting-production --tags Key=Environment,Value=production Key=Service,Value=chalk-meeting
   ```

   On the host, register with the returned code and ID, then start the agent:

   ```sh
   sudo amazon-ssm-agent -register -code "<activation-code>" -id "<activation-id>" -region ap-southeast-1 && sudo systemctl enable --now amazon-ssm-agent
   ```

   Delete the activation (`aws ssm delete-activation --activation-id <activation-id>`) and note the node's `mi-...` ID from `aws ssm describe-instance-information`.

9. **Prove the identity end to end without serving anything.** On the host, check the SSM identity, then read the API's credentials file the way the API will:

   ```sh
   check=/root/chalk-roles-anywhere-check.ini && printf '[default]\ncredential_process = cat /run/chalk/aws/credentials.json\n' | sudo tee "$check" >/dev/null && {
     sudo aws sts get-caller-identity &&
       sudo env AWS_CONFIG_FILE="$check" AWS_SHARED_CREDENTIALS_FILE=/dev/null aws sts get-caller-identity &&
       sudo env AWS_CONFIG_FILE="$check" AWS_SHARED_CREDENTIALS_FILE=/dev/null aws lambda invoke --region ap-southeast-1 --function-name chalk-production-document-renderer --invocation-type DryRun /dev/null
     ok=$?
     sudo rm -f "$check"
     test "$ok" = 0
   }
   ```

   The block removes its config file whatever happens, and still exits non-zero if any check failed. Both identities must be sessions of the meeting node role, and the `DryRun` invoke proves the renderer permission without running it. The recording KMS key needs no separate check here: the role is the one its key policy already names, and the cutover's test recording exercises it.

10. **Pre-pull the release images** so the cutover deploy spends no time downloading. As the chalk user on the host, `podman pull` the API and Sync digests from the manifest.

11. **Let deploys reach the node.** Add `arn:aws:ssm:ap-southeast-1:<account>:managed-instance/<mi-id>` to the `RunExactDeploymentDocumentOnExactHost` statement of the `chalk-production-managed-deploy` role's inline policy, keeping the EC2 instance until the soak ends. Then set up `ssm_run` (section 3) and rehearse the transport with a harmless command:

    ```sh
    printf '{"commands":["podman --version","test -d /home/chalk/.config/containers/systemd"]}' > <tmp>/rehearse.json && ssm_run <mi-id> <tmp>/rehearse.json
    ```

12. **Allow the droplet everywhere the AWS node is allowed.** Five allowlists name the meeting node's address. Add the droplet to each and keep the AWS address in all of them until the soak ends, so a rollback needs no firewall change:
    1. **Standing SFU cloud firewalls.** Add the droplet's `public_ip/32` to `control_addresses` in the private inputs of every standing SFU stack in the [registry](../../infrastructure/registry.ts) that holds a node (`sfu` and `sfu-fra1` today; `sfu-standby` has no saved state, and its plan would create a node), then deploy each:

       ```sh
       CHALK_INFRA_INPUTS=<sfu-inputs.json> pnpm infra deploy sfu production && CHALK_INFRA_INPUTS=<sfu-fra1-inputs.json> pnpm infra deploy sfu-fra1 production
       ```

    2. **Standing SFU host firewalls.** Each node's UFW was set once at first boot and the stack deploy never touches it, so reconcile it to the cloud firewall on every standing node. `--firewall-only` adds the new source before it removes anything and restarts nothing:

       ```sh
       infrastructure/sfu/deploy production <sfu-address> --firewall-only && infrastructure/sfu/deploy production <sfu-fra1-address> --firewall-only
       ```

    3. **SFU window nodes.** Add the droplet's `public_ip/32` as a TCP 8443 source on the `chalk-sfu-window-production-firewall` cloud firewall. The window snapshot also bakes its control sources into UFW, so set the production environment variable `CHALK_SFU_WINDOW_CONTROL_ADDRESSES` to both addresses and rebuild the snapshot at the revision the controller already runs, as [the window runbook](../operators/sfu-window-capacity.md) describes for a hand-run build:

       ```sh
       doctl compute firewall add-rules <window-firewall-id> --inbound-rules "protocol:tcp,ports:8443,address:<public_ip>/32" && infrastructure/sfu/window-image build production --revision <pinned-window-revision> --control-addresses 13.251.144.60/32,<public_ip>/32
       ```

       Then `window-image verify` the new snapshot and `scripts/releases/sfu_window.py pin` it with the same revision. The pin reaches the controller with the cutover deploy, so window nodes the droplet launches accept it. Window nodes already running from the old snapshot accept only AWS, which is why the cutover waits for none to be running.

    4. **Recorder worker egress** (recorder control on only). The recorder pools' `control_addresses` are destinations: workers may only connect out to those addresses on 8443-8444, and after the DNS move they connect to the reserved address, not the droplet's own one. The production recorder stack adds `reserved_ip/32` itself, from the meeting-host stack's output, so the private `recorder` inputs stay as they are. Deploy it with those unchanged inputs (its plan is exactly two Firewall updates), then confirm both pool firewalls list the address:

       ```sh
       CHALK_INFRA_INPUTS=<recorder-inputs.json> pnpm infra deploy recorder production && doctl compute firewall list --output json | jq -e --arg ip "<reserved_ip>/32" '[.[] | select(.name | test("^chalk-recorder-(capture|render)-production$")) | [.outbound_rules[] | select(.ports == "8443-8444") | .destinations.addresses[]] | index($ip) != null] | length == 2 and all'
       ```

    5. **PlanetScale**, if it has an allowlist (preflight step 3).

    Prove the first two from the droplet itself: every standing SFU's control port must accept a TCP connection from it.

    ```sh
    port=$(jq -er .ports.control features/media/sfu/internal/config/node.json) && sed -e "s|PROBE_TARGETS|<sfu-address> <sfu-fra1-address>|" -e "s|PROBE_PORT|$port|" infrastructure/meeting-host/handoff/probe-sfu-control.json > <tmp>/probe.json && ssm_run <mi-id> <tmp>/probe.json
    ```

13. **Close SSH.** Deploy the meeting-host stack again without `ssh_addresses`. The DigitalOcean console still reaches the host.

The host is now ready, holds no production traffic and runs no Chalk service.

## 3. The SSM helper and the handoff scripts

The cutover and rollback run committed SSM Run Command scripts from [`infrastructure/meeting-host/handoff`](../../infrastructure/meeting-host/handoff), which the infrastructure tests run against a fake host. Define this helper in the operator's shell. It waits for the command to finish, prints its output and returns non-zero unless the command succeeded. After 30 minutes it asks SSM to cancel the command and returns non-zero; a cancel is only a request, so a timed-out command counts as still running until `aws ssm get-command-invocation` shows it ended:

```sh
ssm_run() {
  local id status deadline=$((SECONDS + 1800))
  id="$(aws ssm send-command --region ap-southeast-1 --instance-ids "$1" --document-name AWS-RunShellScript --parameters "file://$2" --query Command.CommandId --output text)" || return 1
  while :; do
    status="$(aws ssm get-command-invocation --region ap-southeast-1 --command-id "$id" --instance-id "$1" --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in Pending | InProgress | Delayed) ;; *) break ;; esac
    ((SECONDS < deadline)) || {
      aws ssm cancel-command --region ap-southeast-1 --command-id "$id" --instance-ids "$1" >/dev/null 2>&1
      echo "ssm_run: command $id on $1 has no result after 30 minutes; asked SSM to cancel it, but it may still be running: confirm it stopped before going on" >&2
      return 1
    }
    sleep 5
  done
  aws ssm get-command-invocation --region ap-southeast-1 --command-id "$id" --instance-id "$1" --query '[StandardOutputContent,StandardErrorContent]' --output text
  [ "$status" = Success ] || { echo "ssm_run: $2 on $1 ended $status" >&2; return 1; }
}
```

- [`infrastructure/meeting-host/handoff/fence.json`](../../infrastructure/meeting-host/handoff/fence.json) stops every Chalk process on a host and keeps it down across reboots. Stopping `chalk-runtime.target` alone is not enough, because the target's `Requires=` starts the services but does not stop them, so the API, Sync and the Tunnel connector would keep serving. The script first disables and stops the boot-time restore (cancelling one still running after a reboot, which would otherwise start the runtime again) and the SFU window controller. It then stops each unit in the controller's own order (the connector before the API, so the tunnel stops sending traffic first) and fails unless every unit is inactive or failed, so a unit that refuses to stop or is still starting is caught. A unit that is not installed, such as the recorder units when recorder control is off or the boot restore on a droplet whose first deploy failed, is skipped. It prints `fenced` on success.
- [`infrastructure/meeting-host/handoff/unfence.json`](../../infrastructure/meeting-host/handoff/unfence.json) reverses the fence on a host that still has its installed release. It starts the runtime target from the files under `/run/chalk`. If the host rebooted while fenced, those files are gone, so it runs the boot-time restore instead, which rebuilds them from the pinned release. It fails unless the API, Sync and the connector are running. Only then does it re-enable the boot-time restore and the SFU window controller and print `unfenced`, so a host that did not start stays fenced. It does not start while another host holds the [host lease](../../infrastructure/managed-episode/README.md#one-host-at-a-time).
- [`infrastructure/meeting-host/handoff/pause-sfu-window.json`](../../infrastructure/meeting-host/handoff/pause-sfu-window.json) disables and stops only the SFU window controller, and fails unless it is down or if the host has none, because then something else might be creating window nodes. [`infrastructure/meeting-host/handoff/resume-sfu-window.json`](../../infrastructure/meeting-host/handoff/resume-sfu-window.json) turns it back on and fails unless it runs.
- [`infrastructure/meeting-host/handoff/export-recorder-state.json`](../../infrastructure/meeting-host/handoff/export-recorder-state.json) runs on the fenced AWS node and only reads its volumes. Podman exports each recorder-control volume as the chalk user into its own work directory, and root copies each archive out by reading it as chalk into a root-owned directory under `/var/lib/chalk-handoff`, so no root command acts on a path chalk can replace. It keeps those copies on the host, uploads them with a `SHA256SUMS` file, and prints the sums. It exports all three volumes or nothing: it fails before uploading anything if any volume is missing.
- [`infrastructure/meeting-host/handoff/import-recorder-state.json`](../../infrastructure/meeting-host/handoff/import-recorder-state.json) runs on the fenced droplet before its runtime starts. It downloads the archives into a root-owned directory and checks them against the export's `SHA256SUMS`, so a truncated or mixed-up archive stops it before it creates anything. It only fills a host with no recorder state: if any recorder volume already exists it stops without changing anything, so it never replaces or deletes a volume it did not create. If an import fails, it removes the volumes it created in this run and exits non-zero, which leaves the droplet empty and the import safe to run again. Rootless export and import keep ownership inside the container's user namespace, and the Quadlets mount the volumes with `:U`, so the container user owns the state on the new host.
- [`infrastructure/meeting-host/handoff/clear-recorder-state.json`](../../infrastructure/meeting-host/handoff/clear-recorder-state.json) removes the recorder volumes from a fenced droplet after a rollback, so a later cutover can import fresh state. It refuses while any recorder service runs.

The two recorder scripts name the bucket as `HANDOFF_BUCKET`. Fill it in once, in a private temporary directory, before the window:

```sh
sed -e "s/HANDOFF_BUCKET/<handoff-bucket>/g" infrastructure/meeting-host/handoff/export-recorder-state.json > <tmp>/export-recorder-state.json &&
  sed -e "s/HANDOFF_BUCKET/<handoff-bucket>/g" infrastructure/meeting-host/handoff/import-recorder-state.json > <tmp>/import-recorder-state.json
```

## 4. Cutover (quiet window, about 15 minutes)

1. **Recheck the baseline, pause the window controller and check no window node runs.** The release live on AWS must still be the one preflight checked, and no window node may be running, because one launched from the old snapshot accepts only the AWS address. The SFU window controller on the AWS node is the only thing that creates window nodes, so pause it first: once it is down, nothing can launch a node between the inventory and the fence. The inventory must succeed and list nothing; a failed `doctl` call stops the block rather than reading as an empty list:

   ```sh
   infrastructure/meeting-host/handoff/check-baseline <release-manifest.json> &&
     ssm_run i-069c6f1ba963e42fa infrastructure/meeting-host/handoff/pause-sfu-window.json &&
     ids=$(doctl compute droplet list --tag-name chalk-sfu-window-production --format ID --no-header) &&
     { test -z "$ids" || { echo "window nodes still running: $ids" >&2; false; }; }
   ```

   If a window node is running, or you stop the cutover before the fence for any reason, resume the controller so it can serve and later retire its nodes, then try again after the window closes:

   ```sh
   ssm_run i-069c6f1ba963e42fa infrastructure/meeting-host/handoff/resume-sfu-window.json
   ```

   Meetings get no new window capacity from here until the droplet's deploy starts its own controller, a few minutes in a quiet window.

2. **Add the API setting.** Append `CHALK_AWS_CREDENTIALS_FILE=/run/chalk/aws/credentials.json` to the production `api.env` SSM parameter as a new version. The running AWS API keeps its old environment and ignores it until its next start.

3. **Retarget the deploy path.** Set the `production` environment secret `CHALK_MANAGED_INSTANCE_ID` to `<mi-id>`, and in the SSM parameter `/chalk/production/release/recorder.json` set `runtime.instance_id` to `<mi-id>`.

4. **Fence AWS and copy the recorder state.** The fence drops every socket and starts the outage window. Each step runs only if the one before it succeeded. Run the block that matches preflight step 5.

   With recorder control on:

   ```sh
   ssm_run i-069c6f1ba963e42fa infrastructure/meeting-host/handoff/fence.json &&
     ssm_run i-069c6f1ba963e42fa <tmp>/export-recorder-state.json &&
     ssm_run <mi-id> <tmp>/import-recorder-state.json
   ```

   With recorder control off:

   ```sh
   ssm_run i-069c6f1ba963e42fa infrastructure/meeting-host/handoff/fence.json
   ```

   If the fence fails, AWS may be partly serving. Set the two values from step 3 back, then run `infrastructure/meeting-host/handoff/unfence.json` on the AWS node (as in the rollback) to return it to a known serving state with its window controller on, and stop. If the export or import fails after a good fence, roll back.

   Every file and volume on the AWS node stays in place for rollback.

5. **Deploy to the new node.** Run the Release workflow with `deploy_managed: true`, `managed_environment: production` and the stable manifest of the baseline release from preflight step 2 (classification `none`), exactly as a runtime-input refresh. The controller runs no new migration, installs and enables the boot-time restore and the window snapshot pin, starts the runtime, the Tunnel connector registers, and traffic flows to `sgp1`. The deploy record explains this API start, so no host-change page fires.

6. **Move recording-control.** Point `recording-control.chalkmeet.com` at `<reserved_ip>`.

7. **Verify.** All of these must hold before you leave:
   - The Release run ends with the controller's healthy `RESULT` and `runtime cutover restarted=...`.
   - `https://api.chalkmeet.com/readyz` answers 200, and Axiom shows `api.starting` with the new `CHALK_HOST_BOOT_ID`.
   - A two-person test call joins, shares a camera and reconnects after a page reload.
   - A short recording starts, uploads and plays: this proves KMS, the recorder issuer on 8443-8444, the reserved address and the recorder egress rule.
   - A presented document renders: this proves the renderer invoke through Roles Anywhere.
   - `journalctl -u chalk-aws-credentials` on the host shows a refresh in the last 15 minutes.
   - With recorder control on, within four hours (worker certificates last 12 hours and renew 8 hours before they expire) the issuer's journal on the droplet shows `recorder fleet issuer request` lines with `operation` `renew` and `outcome` `success`, and none rejected. A rejected renewal means a worker registered before the cutover is unknown to the droplet's issuer, so the handoff did not carry: roll back.

## 5. Rollback (about 5 minutes, any time during the soak)

Rollback fences the droplet and restarts the AWS node from its installed release and its own recorder volumes, which nothing has changed since the cutover fenced it. Every allowlist still names the AWS address, so nothing else needs changing first. The same block serves with recorder control on or off:

```sh
ssm_run <mi-id> infrastructure/meeting-host/handoff/fence.json && ssm_run i-069c6f1ba963e42fa infrastructure/meeting-host/handoff/unfence.json
```

No recorder state moves back. With recorder control on, the AWS issuer and fleet controllers resume from their state at the cutover, and the recorder fleet heals itself:

- Workers that existed before the cutover keep their registrations on AWS, so their renewals succeed there as before.
- Workers the droplet's controllers created after the cutover are unknown to the AWS issuer, and none of them re-registers. `Renew` rejects a worker that has no registration as unauthorized (`apps/api/internal/recorderfleetissuer/service.go`). The worker's retry loop only retries an issuer that is unavailable, not one that rejects it (`apps/api/internal/recordernodebootstrap/service.go`). Instead, the AWS fleet controller replaces them:
  1. It finds each such droplet in the provider inventory and adopts it, together with its identity from the shared database (`reconcileJournalInventory` and `advanceReadiness` in `apps/api/internal/recorderfleet/reconciler.go`).
  2. The worker keeps serving until its certificate expires, at most 12 hours later, because the AWS issuer never renews it. Once its heartbeats stop, the controller marks it stale and drains it (`partitionNodes`).
  3. The drain revokes the identity. The AWS issuer records a worker it never registered as revoked instead of rejecting the request (`Revoke`), so the drain finishes rather than stalling with the node still holding a pool slot.
  4. The controller then deletes the droplet and launches replacements that register with the AWS issuer.

  A recording running on such a worker ends when the worker is drained.

- Workers in the AWS journal that the droplet deleted are found missing and dropped from the journal. Their identities still active in the shared database are drained and revoked the same way.

Over the 12 hours after a rollback, expect `missing_node_reconciled`, `identity_revoked` and `node_deleted` actions in the fleet controllers' logs, and rejected renewals only from workers created after the cutover.

If the droplet's fence fails, AWS stays down, because the droplet may still be serving. If SSM cannot reach the droplet at all, power it off instead (`droplet_id` is in the stack output) and keep it off (powering it on would run its boot restore), then run only the unfence line:

```sh
doctl compute droplet-action power-off <droplet_id> --wait && ssm_run i-069c6f1ba963e42fa infrastructure/meeting-host/handoff/unfence.json
```

If the unfence fails, read its output (`journalctl -t chalk-host-lease` says whether another host still holds the lease) and run it again; nothing else in the rollback depends on it. Then set `CHALK_MANAGED_INSTANCE_ID` and `runtime.instance_id` back to `i-069c6f1ba963e42fa` and point `recording-control` back at `13.251.144.60`.

The droplet keeps the recorder volumes it had, which are now stale. Before a later cutover, clear them on the still-fenced droplet so the import can fill it again:

```sh
ssm_run <mi-id> infrastructure/meeting-host/handoff/clear-recorder-state.json
```

Leave `CHALK_AWS_CREDENTIALS_FILE` in `api.env` for now, because the AWS runtime restarts from its installed files and never reads the new version; remove it before the next AWS deploy, or that deploy's API would fail its first AWS call. The AWS API start pages `api-start` because no deploy record explains it; acknowledge it. Expand-only migrations mean a newer release deployed on the new node never blocks the AWS release.

## 6. Soak (48 hours), then retire AWS

Watch for 48 hours: Axiom error rate and `api.starting` events, `chalk-runtime-watchdog` on the new host, recordings finishing, the SFU window controller's logs, and the droplet's CPU and memory graphs against the AWS baseline (CPU average under 20%, memory under 60%). Set `CHALK_PRODUCTION_DROPLET_ID` and `CHALK_DIGITALOCEAN_READ_TOKEN` so the [host change check](../../infrastructure/host-change-alert/README.md) watches the droplet.

When the soak is clean, retire AWS in this order. Each step is final, so do them only after the soak:

1. Remove `13.251.144.60` from every allowlist step 2.12 widened: the standing SFU stacks' and the recorder's `control_addresses` (deploy each stack), each standing SFU's host firewall (`infrastructure/sfu/deploy production <address> --firewall-only`), the window firewall, and `CHALK_SFU_WINDOW_CONTROL_ADDRESSES` with a rebuilt and pinned window snapshot.
2. Remove the EC2 instance from the deploy role's `RunExactDeploymentDocumentOnExactHost` statement.
3. Turn off stop protection and terminate the instance; its 30 GB volume is deleted with it:

   ```sh
   aws ec2 modify-instance-attribute --instance-id i-069c6f1ba963e42fa --no-disable-api-stop && aws ec2 terminate-instances --instance-ids i-069c6f1ba963e42fa
   ```

4. Release the Elastic IP (`aws ec2 release-address --allocation-id <eip-allocation-id>`).
5. Remove the `ec2.amazonaws.com` statement from the meeting node role's trust policy. Keep the role: the recording KMS key policy, the renderer and the dispatcher name it.
6. Delete the repository secret `CHALK_PRODUCTION_INSTANCE_ID`.
7. With recorder control on, delete the handoff copies: `aws s3 rb s3://<handoff-bucket> --force`, and on the droplet (with SSM Run Command) `/var/lib/chalk-handoff`.

## Certificate rotation

The host certificate lasts 825 days and the CA five years. AWS Health warns 45 days before either expires, and the refresher logs a warning in the last 30 days. To rotate, make a new CA and host certificate as in step 2, set the new CA file in the inputs, deploy the stack (the trust anchor's bundle updates in place), then install the new `host.crt` and `host.key` and run the refresher once.
