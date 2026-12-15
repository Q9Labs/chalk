# Move the production meeting node from AWS to DigitalOcean sgp1

This moves Chalk's production API and Sync from the AWS EC2 node (`t4g.small`, `ap-southeast-1`) to the [DigitalOcean meeting host](../../infrastructure/meeting-host/README.md) in `sgp1`. Both are in Singapore, so latency to PlanetScale, the SFUs and users stays the same. The runtime, release manifest, SSM document and controller are unchanged; only the host and its AWS identity move.

The cutover drops every live socket once, as every deploy already does, and the API is unavailable for the few minutes between stopping the AWS runtime and the DigitalOcean deploy turning healthy. Clients reconnect on their own. It cannot be gapless: Sync keeps live rooms in memory on one node and the API runs fleet reconcilers, so the two hosts must never serve at the same time. Nothing is lost, because PlanetScale holds all state and the AWS node stays intact for an instant rollback until the soak ends.

Run it in a quiet window (Singapore night), with no Release, Promote or Hotfix running or queued. Values in angle brackets come from the stack output, the AWS console or 1Password; never paste them into a ticket or this file.

## 1. Preflight (days before)

1. **Operator access.** The operator's AWS profile needs `rolesanywhere:*` on the trust anchor and profile, `iam:UpdateAssumeRolePolicy`, `iam:UpdateRole` and `iam:PassRole` on the meeting node role, `iam:PutRolePolicy` on the deploy role and `ssm:CreateActivation`/`ssm:DeleteActivation`. Check before the window:

   ```sh
   aws rolesanywhere list-trust-anchors --region ap-southeast-1
   ```

2. **An amd64 release.** The droplet is x86_64. Pick the release to deploy (normally the one live on AWS) and confirm its manifest lists `linux/amd64`. If it does not, cut a release that rebuilds both API and Sync images first; the controller refuses an arm64-only manifest before touching anything.

   ```sh
   jq -e '.architectures | index("linux/amd64")' <release-manifest.json>
   ```

3. **PlanetScale access.** Confirm the production database has no IP allowlist, or add the droplet's address (step 2.4) to it.

4. **Lower the recording-control TTL.** In Cloudflare DNS, set `recording-control.chalkmeet.com` (DNS only, not proxied) to a 60-second TTL a day ahead.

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

4. **Note the addresses.** From the stack output: `public_ip` is the droplet's own address, which every outbound connection uses, and `reserved_ip` is the inbound recording address.

5. **Issue the host certificate.** The key is made on the host and never leaves it. On the host:

   ```sh
   sudo openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /etc/chalk/aws-identity/host.key -out /tmp/host.csr -subj "/CN=chalk-production-meeting"
   sudo chmod 0600 /etc/chalk/aws-identity/host.key
   ```

   Copy `/tmp/host.csr` to the operator machine and sign it there, then discard the CA key so the CA can never issue another identity:

   ```sh
   printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > leaf.ext
   openssl x509 -req -in host.csr -CA chalk-meeting-ca.crt -CAkey ca.key -CAcreateserial -days 825 -sha256 -extfile leaf.ext -out host.crt
   shred -u ca.key
   ```

   Copy `host.crt` to `/etc/chalk/aws-identity/host.crt` on the host (mode 0644).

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
   aws iam update-assume-role-policy --role-name chalk-production-meeting-node-20260722 --policy-document file://trust.json
   aws iam update-role --role-name chalk-production-meeting-node-20260722 --max-session-duration 43200
   ```

7. **Start the credential refresher.** On the host, write `/etc/chalk/aws-identity/identity.env` (mode 0600):

   ```sh
   CHALK_AWS_REGION=ap-southeast-1
   CHALK_AWS_TRUST_ANCHOR_ARN=<trust_anchor_arn>
   CHALK_AWS_PROFILE_ARN=<profile_arn>
   CHALK_AWS_ROLE_ARN=arn:aws:iam::<account>:role/chalk-production-meeting-node-20260722
   ```

   ```sh
   sudo systemctl start chalk-aws-credentials.service
   sudo journalctl -u chalk-aws-credentials.service -n 3 --no-pager
   ```

   It must log `credentials refreshed until` a time about 12 hours ahead, and `/run/chalk/aws/credentials.json` must be mode 0400, owned by the chalk user's first subordinate UID plus 65531.

8. **Register the SSM Agent.** From the operator machine, make a one-use activation that expires in an hour:

   ```sh
   aws ssm create-activation --region ap-southeast-1 --iam-role chalk-production-meeting-node-20260722 --registration-limit 1 --expiration-date "$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)" --default-instance-name chalk-meeting-production --tags Key=Environment,Value=production Key=Service,Value=chalk-meeting
   ```

   On the host, register with the returned code and ID, then start the agent:

   ```sh
   sudo amazon-ssm-agent -register -code "<activation-code>" -id "<activation-id>" -region ap-southeast-1
   sudo systemctl enable --now amazon-ssm-agent
   ```

   Delete the activation (`aws ssm delete-activation --activation-id <activation-id>`) and note the node's `mi-...` ID from `aws ssm describe-instance-information`.

9. **Prove the identity end to end without serving anything.** On the host, check the SSM identity, then read the API's credentials file the way the API will:

   ```sh
   sudo aws sts get-caller-identity
   printf '[default]\ncredential_process = cat /run/chalk/aws/credentials.json\n' | sudo tee /root/chalk-roles-anywhere-check.ini >/dev/null
   sudo env AWS_CONFIG_FILE=/root/chalk-roles-anywhere-check.ini AWS_SHARED_CREDENTIALS_FILE=/dev/null aws sts get-caller-identity
   sudo env AWS_CONFIG_FILE=/root/chalk-roles-anywhere-check.ini AWS_SHARED_CREDENTIALS_FILE=/dev/null aws lambda invoke --region ap-southeast-1 --function-name chalk-production-document-renderer --invocation-type DryRun /dev/null
   sudo rm /root/chalk-roles-anywhere-check.ini
   ```

   Both identities must be sessions of the meeting node role, and the `DryRun` invoke proves the renderer permission without running it. The recording KMS key needs no separate check here: the role is the one its key policy already names, and the cutover's test recording exercises it.

10. **Pre-pull the release images** so the cutover deploy spends no time downloading. As the chalk user on the host, `podman pull` the API and Sync digests from the manifest.

11. **Rehearse the deploy transport.** From the operator machine, send a harmless command to the new node and read its output:

    ```sh
    aws ssm send-command --region ap-southeast-1 --instance-ids <mi-id> --document-name AWS-RunShellScript --parameters 'commands=["podman --version","test -d /home/chalk/.config/containers/systemd"]'
    ```

12. **Point the fleets' firewalls at both nodes.** Add the droplet's `public_ip/32` to `control_addresses` in the private `sfu`, `sfu-standby` and `recorder` inputs, keeping the AWS address, then deploy each:

    ```sh
    CHALK_INFRA_INPUTS=<sfu-inputs.json> pnpm infra deploy sfu production
    CHALK_INFRA_INPUTS=<sfu-standby-inputs.json> pnpm infra deploy sfu-standby production
    CHALK_INFRA_INPUTS=<recorder-inputs.json> pnpm infra deploy recorder production
    ```

13. **Let deploys reach the node.** Add `arn:aws:ssm:ap-southeast-1:<account>:managed-instance/<mi-id>` to the `RunExactDeploymentDocumentOnExactHost` statement of the `chalk-production-managed-deploy` role's inline policy, keeping the EC2 instance until the soak ends.

14. **Close SSH.** Deploy the meeting-host stack again without `ssh_addresses`. The DigitalOcean console still reaches the host.

The host is now ready, holds no production traffic and runs no Chalk service.

## 3. Cutover (quiet window, about 10 minutes)

1. **Add the API setting.** Append `CHALK_AWS_CREDENTIALS_FILE=/run/chalk/aws/credentials.json` to the production `api.env` SSM parameter as a new version. The running AWS API keeps its old environment and ignores it until its next start.

2. **Retarget the deploy path.** Set the `production` environment secret `CHALK_MANAGED_INSTANCE_ID` to `<mi-id>`, and in the SSM parameter `/chalk/production/release/recorder.json` set `runtime.instance_id` to `<mi-id>`.

3. **Stop the AWS runtime.** This drops every socket and starts the outage window. It stops the API, Sync, Redis, the Tunnel connector, the recorder control processes and the SFU window controller, and leaves every file in place for rollback:

   ```sh
   aws ssm send-command --region ap-southeast-1 --instance-ids i-069c6f1ba963e42fa --document-name AWS-RunShellScript --parameters 'commands=["runuser -u chalk -- env XDG_RUNTIME_DIR=/run/user/$(id -u chalk) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u chalk)/bus systemctl --user stop chalk-runtime.target","systemctl stop chalk-sfu-window-controller.service","systemctl disable chalk-sfu-window-controller.service"]'
   ```

4. **Deploy to the new node.** Run the Release workflow with `deploy_managed: true`, `managed_environment: production` and the stable manifest of the live release (classification `none`), exactly as a runtime-input refresh. The controller runs no new migration, starts the runtime, the Tunnel connector registers, and traffic flows to `sgp1`. The deploy record explains this API start, so no host-change page fires.

5. **Move recording-control.** Point `recording-control.chalkmeet.com` at `<reserved_ip>`.

6. **Verify.** All of these must hold before you leave:
   - The Release run ends with the controller's healthy `RESULT` and `runtime cutover restarted=...`.
   - `https://api.chalkmeet.com/readyz` answers 200, and Axiom shows `api.starting` with the new `CHALK_HOST_BOOT_ID`.
   - A two-person test call joins, shares a camera and reconnects after a page reload.
   - A short recording starts, uploads and plays: this proves KMS, the recorder issuer on 8443-8444 and the reserved address.
   - A presented document renders: this proves the renderer invoke through Roles Anywhere.
   - `journalctl -u chalk-aws-credentials` on the host shows a refresh in the last 15 minutes.

## 4. Rollback (about 2 minutes, any time during the soak)

The AWS node is untouched, so rollback restarts it and stops the new node.

```sh
aws ssm send-command --region ap-southeast-1 --instance-ids <mi-id> --document-name AWS-RunShellScript --parameters 'commands=["runuser -u chalk -- env XDG_RUNTIME_DIR=/run/user/$(id -u chalk) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u chalk)/bus systemctl --user stop chalk-runtime.target","systemctl stop chalk-sfu-window-controller.service"]'
aws ssm send-command --region ap-southeast-1 --instance-ids i-069c6f1ba963e42fa --document-name AWS-RunShellScript --parameters 'commands=["systemctl enable --now chalk-sfu-window-controller.service","runuser -u chalk -- env XDG_RUNTIME_DIR=/run/user/$(id -u chalk) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u chalk)/bus systemctl --user start chalk-runtime.target"]'
```

Then set `CHALK_MANAGED_INSTANCE_ID` and `runtime.instance_id` back to `i-069c6f1ba963e42fa` and point `recording-control` back at `13.251.144.60`. Leave `CHALK_AWS_CREDENTIALS_FILE` in `api.env`, or the next AWS deploy would fail its first AWS call: remove it before that deploy. The AWS API start pages `api-start` because no deploy record explains it; acknowledge it. Expand-only migrations mean a newer release deployed on the new node never blocks the AWS release.

## 5. Soak (48 hours), then retire AWS

Watch for 48 hours: Axiom error rate and `api.starting` events, `chalk-runtime-watchdog` on the new host, recordings finishing, the SFU window controller's logs, and the droplet's CPU and memory graphs against the AWS baseline (CPU average under 20%, memory under 60%). Set `CHALK_PRODUCTION_DROPLET_ID` and `CHALK_DIGITALOCEAN_READ_TOKEN` so the [host change check](../../infrastructure/host-change-alert/README.md) watches the droplet.

When the soak is clean, retire AWS in this order. Each step is final, so do them only after the soak:

1. Remove the AWS address from the `sfu`, `sfu-standby` and `recorder` `control_addresses` and deploy the three stacks.
2. Remove the EC2 instance from the deploy role's `RunExactDeploymentDocumentOnExactHost` statement.
3. Turn off stop protection and terminate the instance; its 30 GB volume is deleted with it:

   ```sh
   aws ec2 modify-instance-attribute --instance-id i-069c6f1ba963e42fa --no-disable-api-stop
   aws ec2 terminate-instances --instance-ids i-069c6f1ba963e42fa
   ```

4. Release the Elastic IP (`aws ec2 release-address --allocation-id <eip-allocation-id>`).
5. Remove the `ec2.amazonaws.com` statement from the meeting node role's trust policy. Keep the role: the recording KMS key policy, the renderer and the dispatcher name it.
6. Delete the repository secret `CHALK_PRODUCTION_INSTANCE_ID`.

## Certificate rotation

The host certificate lasts 825 days and the CA five years. AWS Health warns 45 days before either expires, and the refresher logs a warning in the last 30 days. To rotate, make a new CA and host certificate as in step 2, set the new CA file in the inputs, deploy the stack (the trust anchor's bundle updates in place), then install the new `host.crt` and `host.key` and run the refresher once.
