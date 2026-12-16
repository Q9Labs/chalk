# Meeting host

The DigitalOcean `sgp1` host that takes over Chalk's production API and Sync from the AWS meeting node (a `t4g.small` in `ap-southeast-1`). It runs the unchanged [managed runtime](../managed-episode/README.md): the same release manifest, SSM document, host controller, Quadlets and Cloudflare Tunnel. Only the host and its AWS identity differ. The cutover is in [the runbook](../../docs/runbooks/chalk-meeting-do-sgp1-cutover.md). Its scripts are in [handoff](handoff) and tested by `handoff.test.ts` and `recorder-handoff.test.ts`: the fail-closed baseline check, the SFU control-port probe, and the SSM Run Command scripts that pause and resume the SFU window controller, fence and unfence a host, copy the recorder-control volumes from AWS to the droplet, and clear them from the droplet after a rollback.

## What the stack owns

| Resource      | What it is for                                                                                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Node`        | The droplet, `s-2vcpu-2gb` Ubuntu 24.04 x64 by default, prepared by [`cloud-init.yaml.tpl`](cloud-init.yaml.tpl). The standing-droplet provider never replaces or powers off a live node. |
| `Firewall`    | Opens TCP 8443-8444 (recording mTLS control and the issuer), the only ports the EC2 security group opens, and SSH only from listed operator addresses.                                    |
| `Address`     | A reserved IPv4 that `recording-control` DNS names, so a replacement host keeps the recorders' address.                                                                                   |
| `TrustAnchor` | The IAM Roles Anywhere CA that signed the host certificate.                                                                                                                               |
| `Profile`     | Lets a certificate from that CA take 12-hour sessions of the meeting node role.                                                                                                           |

The stack owns no IAM role. The host acts as the existing meeting node role, so the recording KMS key policy, the renderer and dispatcher invoke policies and the SSM parameter access stay exactly as they are. The role's trust policy, its session limit and the deploy role's `ssm:SendCommand` target are changed by hand in the runbook, because no stack owns those roles today.

## How the host reaches AWS without an instance role

- **The SSM Agent** is registered as an SSM hybrid managed node (`mi-...`) with a one-time activation for the meeting node role. Run Command delivers releases exactly as on EC2, and the agent writes the role's credentials to root's shared credentials file, which the controller's `aws` CLI uses to read SSM inputs.
- **The API container** has no shell and no metadata service to ask. `chalk-aws-credentials` (a root timer, every 15 minutes) runs the pinned Roles Anywhere signing helper with the host key and writes a 12-hour session to `/run/chalk/aws/credentials.json`, owned by the host UID the container's UID 65532 maps to, mode 0400. The API mounts `/run/chalk/aws` read-only and reads the file because `api.env` sets `CHALK_AWS_CREDENTIALS_FILE`. A broken file never falls back to another credential source.
- **The host key** is generated on the host and never leaves it. The CA key signs that one certificate and is then discarded, so the CA cannot issue a second identity. The role trusts only this trust anchor and the subject `CN=chalk-production-meeting`.

## Capacity

The rule for every DigitalOcean move is to match or beat the AWS capacity it replaces. The `t4g.small` has 2 vCPUs and 2 GiB, and its CPU peaked at 66% of both vCPUs (about 1.3 vCPU) in the 30 days to 14 December 2026, with memory at most 52% used. One shared vCPU would saturate at that peak, so the floor is `s-2vcpu-2gb` (2 vCPUs, 2 GiB, 60 GB disk against 30 GB, 3 TB of pooled transfer against about 0.4 TB a month out). `s-2vcpu-4gb` is the only other size the inputs accept. The droplet is x86_64, so it needs a release whose manifest lists `linux/amd64`, which only a release that rebuilt both application images does; the controller refuses any other.

## Inputs

`CHALK_INFRA_INPUTS` names a private JSON file; credentials are never inputs.

```json
{
  "environment": "production",
  "role_arn": "arn:aws:iam::<account>:role/chalk-production-meeting-node-20260722",
  "trust_anchor_certificate_file": "/path/to/chalk-meeting-ca.crt",
  "ssh_addresses": ["<operator-ip>/32"]
}
```

`size` (`s-2vcpu-2gb`), `region` (`sgp1`) and `ssh_key_name` (`chalk-sfu-operator`, an existing DigitalOcean key the stack never owns) are optional. `ssh_addresses` defaults to none, so SSH is closed; open it from your own address while you bootstrap and close it again by deploying without it. A world-open address is refused. The operator needs `DIGITALOCEAN_TOKEN` and an AWS profile allowed to manage Roles Anywhere.

```sh
CHALK_INFRA_INPUTS=/path/to/inputs.json CHALK_MEETING_HOST_PRODUCTION_BOOTSTRAP=approved pnpm infra bootstrap meeting-host production
CHALK_INFRA_INPUTS=/path/to/inputs.json pnpm --dir infrastructure exec tsx meeting-host/render-cloud-init.ts
pnpm --dir infrastructure exec tsx --test meeting-host/config.test.ts releases/bootstrap-meeting-host.test.ts
```

The bootstrap refuses any stack with saved state and creates exactly the six resources above. After it succeeds, mark the registry row Alchemy-seeded so the generic deploy owns the stack.
