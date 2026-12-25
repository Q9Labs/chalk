# Run the recording tools on the server

The API image carries two tools that an operator runs by hand:

| Tool in the image                     | What it does                                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `chalk-recording-recover`             | Finishes a lost recording from its stored pieces: [rules](../recording/completion-recovery.md) |
| `chalk-recording-transcription-rearm` | Gives a failed transcript a fresh start: [rules](recording-transcription-rearm.md)             |

Run them on the server that runs the API. They use the settings the API already
has there, so no login leaves the machine. Nothing starts them by itself: no
unit, timer or deploy step names them.

Each run is a container of its own that is removed when it ends. It uses the
**server's own network** (`--network host`). Never use `chalk-runtime`, the
network of the API's container: a container that joins or leaves it can cut the
API and Sync off for up to 41 seconds
([#2214](https://github.com/Q9Labs/chalk/pull/2214)).

## Set up the shell

Open a root shell on the server and paste this once. It uses the image that the
API runs now, so the tool and the database always fit together.

```sh
cd /
chalk_podman() { runuser -u chalk -- env XDG_RUNTIME_DIR="/run/user/$(id -u chalk)" podman "$@"; }
image="$(chalk_podman inspect --format '{{.Image}}' chalk-api)"
recording_tool() {
  tool="$1"
  shift
  chalk_podman run --rm --name "$tool" --pull=never --network host --env-file /run/chalk/env/api.env \
    --user 65532:65532 --read-only --cap-drop=all --security-opt no-new-privileges \
    --memory 256m --pids-limit 128 --log-driver none \
    --entrypoint "/usr/local/bin/$tool" "$image" "$@"
}
```

The settings come from the API's file. Never put a database address or a key on
the command line, and don't print the file. `--log-driver none` keeps the output
in your shell and out of the server's log.

## Recover a recording

1. Dry run. It changes nothing and answers `would be accepted` or
   `refused by rule <name>`.

   ```sh
   recording_tool chalk-recording-recover --dry-run --tenant-id "$TENANT_ID" --recording-id "$RECORDING_ID"
   ```

2. Only when it would be accepted. Each recording gets one recovery, so keep the
   request ID: the same command with the same ID is safe to repeat.

   ```sh
   REQUEST_ID="$(cat /proc/sys/kernel/random/uuid)"
   echo "$REQUEST_ID"
   recording_tool chalk-recording-recover --tenant-id "$TENANT_ID" --recording-id "$RECORDING_ID" --request-id "$REQUEST_ID" --operator "$OPERATOR" --reason "completion fault repaired"
   ```

## Re-arm a transcript

1. Dry run. This is what the tool does without `--apply`. It uses read-only
   database sessions and prints a report.

   ```sh
   recording_tool chalk-recording-transcription-rearm --recording "$RECORDING_ID"
   ```

2. Only when the report says `eligible`:

   ```sh
   recording_tool chalk-recording-transcription-rearm --recording "$RECORDING_ID" --apply --operator "$OPERATOR" --reason "restore failed transcript"
   ```

`$OPERATOR` is your own name or address, for the audit row. Both tools only put
the work back in the queue. The recorder and the transcriber then do it as usual.

## If a run is cut off

`Ctrl-C`, or a lost connection to the server, stops the run and removes the
container. Only a killed `podman` leaves it running, and then it still ends by
itself after 15 minutes at the latest and is removed. To see whether one is
there, or to stop it:

```sh
chalk_podman ps --all --filter name=chalk-recording
chalk_podman stop chalk-recording-recover
```

Both tools are safe to run again: recover with the same request ID, operator and
reason, and re-arm as it is.
