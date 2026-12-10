package recorderworker

import (
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// captureTapID names the attempt's one tap on its own socket connection.
const captureTapID = 1

// transport opens the attempt's peer and the coordinator that drives it. With
// a tap path the peer is the colocated SFU's local capture tap: no WebRTC peer,
// no capture connection and no SDP signaling. Without one it is the Pion peer
// and the signaling coordinator.
func (f *PionCaptureAttemptFactory) transport(authority recordercapture.AttemptAuthority) (CapturePeer, captureCoordinator, error) {
	if f.tapPath != "" {
		peer, err := NewLocalTapPeer(LocalTapPeerConfig{
			SocketPath: f.tapPath, TapID: captureTapID, TenantID: authority.TenantID.String(), EpisodeID: authority.EpisodeID.String(), Epoch: authority.CaptureEpoch,
		})
		if err != nil {
			return nil, nil, fmt.Errorf("open local capture tap for epoch %d: %w", authority.CaptureEpoch, err)
		}
		coordinator, err := recordercapture.NewTapCoordinator(authority, peer, f.coord)
		if err != nil {
			_ = peer.Close()
			return nil, nil, fmt.Errorf("create capture tap coordinator: %w", err)
		}
		return peer, coordinator, nil
	}
	peer, err := f.peer(pion.Config{CaptureEpoch: authority.CaptureEpoch})
	if err != nil {
		return nil, nil, fmt.Errorf("create capture peer for epoch %d: %w", authority.CaptureEpoch, err)
	}
	if peer == nil || peer.Epoch() != authority.CaptureEpoch {
		if peer != nil {
			_ = peer.Close()
		}
		return nil, nil, fmt.Errorf("%w: peer epoch does not match server epoch", ErrInvalidCaptureAttempt)
	}
	coordinator, err := recordercapture.NewCoordinator(authority, f.signaling, peer, f.coord)
	if err != nil {
		_ = peer.Close()
		return nil, nil, fmt.Errorf("create capture coordinator: %w", err)
	}
	return peer, coordinator, nil
}
