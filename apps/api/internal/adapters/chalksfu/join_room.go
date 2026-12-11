package chalksfu

import (
	"net/http"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// joinRoomWait is how long a join the node refused for room waits before it asks again. The Episode
// lives on that node, so room comes back only as people leave or a hold lapses, never from a new node.
const joinRoomWait = 15 * time.Second

// waitForRoom turns a node's capacity_exceeded refusal of a join (node_full, episode_full, a closed
// host guard and the like) into a capacity wait, so the caller's SDK shows the call getting ready and
// asks again instead of failing with an opaque media.unavailable. The refusal stays wrapped, so the
// request log keeps the node's status, code and reason (upstream_status, upstream_code,
// error_detail); the node itself logs and alerts on the refusal (sfu.admission.refused).
func waitForRoom(err error) error {
	upstream, ok := mediaplane.UpstreamOf(err)
	if !ok || upstream.UpstreamStatus() != http.StatusTooManyRequests || upstream.UpstreamCode() != protocol.CodeCapacityExceeded {
		return err
	}
	return &mediaplane.CapacityWaitError{RetryAfter: joinRoomWait, Err: err}
}
