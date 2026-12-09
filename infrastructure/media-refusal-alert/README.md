# Media refusal check

`media-refusal-check.mjs` runs every five minutes from the [media refusal workflow](../../.github/workflows/media-refusal-check.yml). It queries the last ten minutes of production logs in Axiom for `sfu.admission.refused` lines from Chalk SFU nodes, keeps the reasons that mean the node had no room (its packet budget, its session table or its host guard), and posts to Oncall when one node turned away two or more distinct Participants. One person retrying a refused join repeats the same refusal, so it never pages alone.

A refused join is a person who cannot get into a call they were invited to. The usual cause is a booked class that grew past what its node had left: see [scheduled SFU capacity](../../docs/operators/sfu-window-capacity.md) for how placement sizes booked classes and what the window controller's plan says. The API logs `chalk_sfu.placement_short` when it starts a booked class on a node without room for its roster, and `chalk_sfu.overflow` when it refuses a new call outright; those name the call that is likely to be refused next.

One incident per node incarnation, keyed `media-refusal:chalk:<node_incarnation>`; Oncall dedupes overlapping windows by key. A fired alert, a query failure or a webhook failure fails the run so GitHub emails it. Malformed, partial, estimated, non-JSON and HTTP error responses fail rather than imply health. Empty results succeed without posting.

Privacy: the APL projects only the node incarnation, reason and counts, so Participant and Episode ids never leave Axiom. Public workflow output has only aggregate counts.

Secrets: the same `CHALK_AXIOM_QUERY_TOKEN`, `CHALK_AXIOM_LOG_DATASET` and `ONCALL_WEBHOOK_URL` as the [listener audio check](../listener-audio-alert/README.md). The dataset must hold the SFU nodes' logs as well as the API's.

Run the workflow by hand with `drill` set to send one marked test to Oncall; it needs only the webhook. Oncall acts only on checks in its registry, so the `media-refusal` scope must be registered there for Chalk. Posting alone does not make the alarm operational.

```sh
node --test infrastructure/media-refusal-alert/*.test.mjs
```

To undo, delete the workflow and this folder and remove its entry from the checks register. Keep the shared secrets and `infrastructure/axiom-tabular.mjs`, which the listener audio check also uses.
