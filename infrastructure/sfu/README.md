# Chalk SFU infrastructure

This is the operator guide for the SFU fleet. Script names, firewall details, certificate file layouts, deploy ordering and setting names belong in the deploy code and the API configuration; this file keeps the operational decisions and rollback judgment.

## Ownership

Alchemy owns production infrastructure changes through the repository's infrastructure tooling.

A node is disposable infrastructure; the control-plane certificates and placement data are not. Rebuilding a node must never require inventing new authority or weakening firewall rules. Widen access only for the moment an install needs it, then narrow it again.

## Upgrade judgment

SFU nodes move before the API when the SFU source changes. A behind node is normal during an upgrade, not a failure by itself. The unsafe state is running a new API against a node whose wire protocol it no longer accepts.

The recorder beside a node is the other way round. It must never be newer than the live API, because an older API does not say when a track ended, and the recorder then drops the sound before each mute and at the end of every class. `deploy production <address> --worker-only` asks the live API which build it is and refuses a newer recorder before it changes the node. `--ahead-of-api` overrides that; use it only when no recorder at all would be worse.

Live calls matter more than node freshness. A normal release drains a node and refuses to begin while live calls would be interrupted. Rollback and hotfix paths may force movement because they are already emergency actions, but the operator must understand that forcing means interruption.

A standing node the window controller keeps is never upgraded in place: the controller boots its replacement from the release snapshot, drains the old node only once the new one serves, and deletes it when its last class and capture end ([Standing nodes the window controller keeps](../../docs/operators/sfu-regions.md#standing-nodes-the-window-controller-keeps)). Prefer that to a static node wherever a release must not wait for quiet.

Nodes only move forward in normal operation. A rollback may still use an older node's newer protocol when compatibility allows it; do not manufacture downtime just to make versions match aesthetically.

## API connection

The API reaches nodes through mutually authenticated provider-bridge identity. The `CHALK_SFU_*` settings are defined in `apps/api/internal/config/chalk_sfu.go`; managed-environment examples live beside the managed deployment configuration. Capture and colocated capture are independent rollout decisions: serving media does not imply recording capture is safe, and colocated capture does not remove the need for the fallback fleet.

Keep production capture off until recording parity evidence says otherwise. A capture failure must never cost the underlying call.

The colocated capture worker ships with the SFU. A bundle with a `capture.conf` makes each release install the worker and the node's identity from the bundle, and the worker container is the node's first OOM victim, so a capture can never cost the SFU its memory. Its rollout, readiness and both rollbacks are in [Rollout and rollback](../../docs/recording-transcription.md#rollout-and-rollback).

## Certificates and secrets

The deploy bundle is operational authority. Keep certificate private keys out of Git and treat expiry as a release blocker, not a surprise discovered during deployment. Refresh the bundle from an operator machine after changing node inventory, host keys, SSH keys or telemetry headers.

The CA key stays in the password store. Nodes receive only what they need to serve; CI receives only what deployment needs. A node image should not carry SSH or cloud credentials just because they were convenient at build time.

## Admission and pausing

Pausing new Episodes is a fleet-level operational control that leaves live calls alone. Prefer it to restarting nodes or the API when the goal is to stop new load. Resume deliberately and record the reason when the pause was part of an incident.

Admission protection is host-local. CPU steal, CPU pressure, packet pacing and buffer errors are signals that new work would make existing calls worse; readiness must explain why a node is refusing work so the operator can distinguish capacity from failure.

## Windows and snapshot nodes

A window node is prebuilt capacity for predictable demand. Its image must boot without private SSH or cloud authority. Telemetry is enabled only when the controller supplies the needed headers; otherwise absence of export is expected, not a node fault.

While a window is open its empty nodes take every new Episode, so a window without log export leaves those calls with no SFU rows. The controller says at start whether its nodes will export logs and metrics and turns export off, rather than stopping, when its settings cannot work. The first-boot install stops before restarting the node when the snapshot's templates do not take an edit, and the API marks a node whose logs stay local when it enters placement. The headers travel in the Droplet's user data, which its metadata service serves for the node's life; they never appear in a log line.

Sealing an image is a security boundary. Do not bake in a capture worker identity, SSH key, host key or token that the runtime node is supposed to receive later. A window image may carry the capture worker's image; the controller issues each node its worker identity when it creates the Droplet ([Capture beside a window node](../../docs/operators/sfu-window-capacity.md#capture-beside-a-window-node)).

## Watching the cohort

Node health is a cohort question: one sick node can be capacity loss while repeated admission refusal across nodes is a platform incident. Use readiness reasons and placement outcomes together. A node that answers but refuses calls is not healthy capacity.

Before raising capacity, know whether the limit is packet budget, host CPU steal, subscriptions, capture slots or placement policy. Raising the wrong limit moves the failure into live calls.
