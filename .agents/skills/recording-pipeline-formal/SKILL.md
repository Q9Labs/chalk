---
name: recording-pipeline-formal
description: 'Model-check the recording pipeline across Sync and the API with TLA+. Use when a change touches the capture job lease or claim, segment writes, stop handling, recovery or reservation expiry in recording_pipeline.sql or recording_key_object_authority.sql, the Sync recording start, stop or Episode end path (recording.ex, external_operation_consumer.ex, external_operation_planner.ex, external_operation_finalizer.ex, episodes/reducer.ex), the SFU executor, when CI''s "Recording pipeline model" check fails, or to prove a recording ordering bug.'
---

# Recording pipeline model

Sync owns the recording row and the Episode that ends it, while the API owns the pipeline, the capture lease and the nodes that claim it. The model checks that one node writes at a time, that a stop holds and that an ended Episode always finishes its recording.

```sh
tools/formal/recording-pipeline/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat 941d5710deeddb444ef904519bf2a792f608fd36 -- $(node tools/formal/select-models.mjs --paths recording-pipeline)
```

Read any changed function against the model action that names it.

- `tools/formal/recording-pipeline/RecordingPipeline.tla`: the rules and actions, each with a plain sentence. `tools/formal/recording-pipeline/anchors` ties the actions to the code.
- `tools/formal/recording-pipeline/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
