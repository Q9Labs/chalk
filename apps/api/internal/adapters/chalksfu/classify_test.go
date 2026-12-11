package chalksfu

import (
	"errors"
	"net/http"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

func TestClassifyKeepsTheNodesReasonForARefusedRequest(t *testing.T) {
	err := classify(http.StatusBadRequest, []byte(`{"error":{"code":"invalid_request","message":"x","detail":"offer_section_unnamed"}}`))
	if !errors.Is(err, mediaplane.ErrInvalidSignalRequest) {
		t.Fatalf("err %v, want an invalid signal request", err)
	}
	upstream, ok := mediaplane.UpstreamOf(err)
	if !ok || upstream.UpstreamStatus() != http.StatusBadRequest || upstream.UpstreamCode() != "invalid_request" || upstream.UpstreamDetail() != "offer_section_unnamed" {
		t.Fatalf("upstream %+v, want 400 invalid_request offer_section_unnamed", upstream)
	}
}

func TestClassifyAcceptsANodeThatSendsNoReason(t *testing.T) {
	err := classify(http.StatusBadRequest, []byte(`{"error":{"code":"invalid_request","message":"x"}}`))
	upstream, ok := mediaplane.UpstreamOf(err)
	if !ok || upstream.UpstreamDetail() != "" {
		t.Fatalf("upstream %+v, want no detail", upstream)
	}
}

// A node that refuses a join for room answers 429 capacity_exceeded. The join waits for room, as the
// SDK does for a capacity wait, instead of failing as an opaque media.unavailable, and the node's
// status and reason stay on the error for the request log.
func TestAJoinTheNodeRefusesForRoomWaitsForRoom(t *testing.T) {
	refused := classify(http.StatusTooManyRequests, []byte(`{"error":{"code":"capacity_exceeded","message":"x","detail":"node_full"}}`))
	err := waitForRoom(refused)
	var wait *mediaplane.CapacityWaitError
	if !errors.As(err, &wait) || wait.RetryAfter != joinRoomWait || !errors.Is(err, mediaplane.ErrCapacityWait) {
		t.Fatalf("err %v, want a capacity wait of %s", err, joinRoomWait)
	}
	upstream, ok := mediaplane.UpstreamOf(err)
	if !ok || upstream.UpstreamStatus() != http.StatusTooManyRequests || upstream.UpstreamDetail() != "node_full" {
		t.Fatalf("upstream %+v, want 429 node_full", upstream)
	}
	other := classify(http.StatusTooManyRequests, []byte(`{"error":{"code":"forbidden","message":"x"}}`))
	if err := waitForRoom(other); err != other {
		t.Fatalf("a 429 that is not a refusal for room became %v", err)
	}
}
