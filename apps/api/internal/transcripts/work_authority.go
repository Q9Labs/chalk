package transcripts

import (
	"time"

	"github.com/q9labs/chalk/apps/api/internal/jobqueue"
)

// WorkLeaseDuration also bounds presigned worker PUT authorities. A completed
// job may clear its lease before the previously issued URL actually expires.
const WorkLeaseDuration = jobqueue.MaxLease

// ArtifactBackoff spaces the attempts at transcribing a chunk or writing the finished Transcript.
var ArtifactBackoff = jobqueue.Backoff{First: 30 * time.Second, Max: 10 * time.Minute}

// CleanupBackoff spaces the attempts at deleting a stored object. Its cap stays under LocalCleanupInterval, so
// an hourly pass never just misses a job.
var CleanupBackoff = jobqueue.Backoff{First: 5 * time.Minute, Max: 30 * time.Minute}
