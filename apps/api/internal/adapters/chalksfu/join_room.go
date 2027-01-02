package chalksfu

import (
	"fmt"
	"net/http"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// joinRoomWait is how long a join the node refused for room waits before it asks again. The Episode
// lives on that node, so room comes back only as people leave or a hold lapses, never from a new node.
const joinRoomWait = 15 * time.Second

// refusedForRoom explains a node's capacity_exceeded refusal of a join. A node that says the Episode itself is full
// (episode_full) makes it mediaplane.ErrEpisodeFull: the person is told so and nobody waits. Any other reason (node_full,
// a closed host guard and the like), and a node that predates the detail, makes it a capacity wait, so the caller's SDK
// shows the call getting ready and asks again. The refusal stays wrapped either way, so the request log keeps the node's
// status, code and reason (upstream_status, upstream_code, error_detail); the node itself logs and alerts on the refusal
// (sfu.admission.refused).
func refusedForRoom(err error) error {
	upstream, ok := mediaplane.UpstreamOf(err)
	if !ok || upstream.UpstreamStatus() != http.StatusTooManyRequests || upstream.UpstreamCode() != protocol.CodeCapacityExceeded {
		return err
	}
	if upstream.UpstreamDetail() == protocol.DetailEpisodeFull {
		return fmt.Errorf("%w: %w", mediaplane.ErrEpisodeFull, err)
	}
	return &mediaplane.CapacityWaitError{RetryAfter: joinRoomWait, Err: err}
}
