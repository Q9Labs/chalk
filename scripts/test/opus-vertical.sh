#!/usr/bin/env bash
set -euo pipefail

directory="${1:-$(mktemp -d /tmp/chalk-opus-vertical.XXXXXX)}"
mkdir -p "$directory"
(
  cd apps/api
  CHALK_OPUS_VERTICAL_DIR="$directory" go test -run 'TestOpusTranscriptVerticalFixture|TestTranscriptionAttemptCommitsDirectOggSpeechChunks' ./internal/recorderworker
)
CHALK_OPUS_VERTICAL_DIR="$directory" pnpm --dir apps/transcription-dispatcher test --run vertical-slice
printf 'vertical artifacts: %s\n' "$directory"
