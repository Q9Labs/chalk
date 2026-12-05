# Recording diagnosis

The `Recording diagnosis` workflow tells an operator why Recordings and Transcripts failed in a time window, without anyone holding a production log token. It reads the production logs with the query token GitHub already stores, and returns the rows encrypted to the operator's own `age` recipient. Nobody else can open the report, and the run's public log shows counts only.

It reads two sets of rows from the log dataset:

- **Pipeline events:** every `recording.*`, `recording_sources.*`, `recorder.*`, `recorder_fleet.*`, `transcript.*` and `transcription.*` event in the window, plus the SFU's source-lease failures and the transcription dispatcher's failure events. They show whether the recorder fleet was ready or slow to start, when a capture was claimed, what it captured (`recording.capture_finished` with its outcome, track and packet counts), why an attempt failed, what recovery decided, and why a render or Transcript failed.
- **Call events:** for each Episode those rows name, the Chalk SFU events that show whether anyone sent media (`sfu.session.*`, `sfu.publication.*`, `sfu.media.ingress`, `sfu.unmute.first_voiced`). They separate "nobody published a camera or microphone" from "media arrived but the recorder did not capture it".

The window may be up to 7 days and is read in 6-hour slices of at most 20,000 rows each. summary.json says when a slice reached that cap. The Axiom log dataset keeps events for 30 days, so the window must fall inside the last 30 days.

## Run it

Make a key pair on your own machine and keep the identity file private:

```sh
age-keygen -o ~/.config/chalk/recording-diagnosis.key
```

Start the workflow with the public key that command printed (`age1…`) and the UTC window:

```sh
gh workflow run recording-diagnosis.yml -f recipient=age1... -f since=2026-12-03T00:00:00Z -f until=2026-12-04T00:00:00Z
```

When it finishes, download the artifact and open it:

```sh
gh run download <run-id> --name recording-diagnosis-<run-id>
age --decrypt --identity ~/.config/chalk/recording-diagnosis.key report.tar.gz.age | tar -xz
```

The folder holds summary.json, `pipeline-events.jsonl` and `call-events.jsonl`. They carry Tenant, Episode and Recording ids, so keep them private. Never paste them into a public pull request or issue, and delete them when the diagnosis is done. The artifact itself expires after one day.
