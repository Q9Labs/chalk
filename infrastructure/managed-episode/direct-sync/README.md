# Retired direct Sync trial

The former persistent Nightly host was removed on 2026-11-15 (PR #1432). This
trial is deliberately not cut over or deployed with Alchemy, and no ephemeral
Nightly proof needs it.

Runtime proxy assets and the original `opentofu/` root stay at their established
paths because the root's Nightly state still owns live residue. On 2026-12-13 the
state (`direct-sync/nightly/terraform.tfstate` in the Nightly state bucket) held:

- the `chalk-nightly-direct-sync` security group in `ap-southeast-1`, live and
  attached to nothing, with one HTTPS ingress rule;
- the Cloudflare record `nightly-sync-direct.chalkmeet.com`, still resolving to
  `52.76.88.180`, an address this AWS account no longer holds;
- an interface attachment whose network interface no longer exists.

Remove them through this root with the original protected backend and
variables, never a new state root, and review a saved `plan -destroy` before
applying it. The root looks up its host; it must not delete that borrowed host.

```sh
tofu -chdir=infrastructure/managed-episode/direct-sync/opentofu init -reconfigure -backend-config=/private/direct-sync/nightly/backend.hcl
tofu -chdir=infrastructure/managed-episode/direct-sync/opentofu plan -destroy -var-file=/private/direct-sync/nightly/terraform.tfvars -out=/private/direct-sync/nightly/retire.tfplan
tofu -chdir=infrastructure/managed-episode/direct-sync/opentofu show /private/direct-sync/nightly/retire.tfplan
tofu -chdir=infrastructure/managed-episode/direct-sync/opentofu apply /private/direct-sync/nightly/retire.tfplan
```

Once the state is empty, delete this directory, the
[trial runbook](../../nightly/direct-sync-trial.md) and the OpenTofu pin in
`.tool-versions`.
