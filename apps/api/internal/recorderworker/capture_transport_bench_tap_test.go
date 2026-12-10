package recorderworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func runCaptureBenchTapSFU() error {
	input := json.NewDecoder(os.Stdin)
	path := os.Getenv("CAPTURE_BENCH_SOCKET")
	_ = os.Remove(path)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	conn, err := listener.AcceptUnix()
	if err != nil {
		return err
	}
	writer, err := protocol.NewCaptureTapWriter(conn, protocol.DefaultCaptureTapWriterConfig())
	if err != nil {
		return err
	}
	controls := make(chan error, 1)
	go func() {
		reader := protocol.NewCaptureTapFrameReader(conn)
		frameType, _, err := reader.Read()
		if err == nil && frameType != protocol.CaptureTapFrameStart {
			err = errors.New("first tap control was not start")
		}
		controls <- err
	}()
	if err := <-controls; err != nil {
		return err
	}
	shape := captureBenchShape()
	for _, spec := range shape {
		codec := protocol.CaptureTapCodecOpus
		kind := protocol.CaptureTapKindAudio
		if spec.Kind == captureplane.TrackKindVideo {
			codec, kind = protocol.CaptureTapCodecVP8, protocol.CaptureTapKindVideo
		}
		source := protocol.CaptureTapSourceCamera
		if spec.Source == captureplane.TrackSourceMicrophone {
			source = protocol.CaptureTapSourceMicrophone
		} else if spec.Source == captureplane.TrackSourceScreen {
			source = protocol.CaptureTapSourceScreen
		}
		frame, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 1, StreamID: spec.StreamID, Owner: spec.Owner, Track: spec.Track, Codec: codec, Source: source, Kind: kind, Layer: protocol.CaptureTapLayerHigh, PayloadType: spec.PayloadType, ClockRate: spec.ClockRate, SSRC: spec.StreamID * 1000})
		if err != nil {
			return err
		}
		writer.EnqueueFrame(frame, true)
	}
	baseline := captureBenchMemNow()
	profile, err := captureBenchStartProfile()
	if err != nil {
		return err
	}
	started := time.Now()
	ctx, cancel := context.WithCancel(context.Background())
	var sent atomic.Uint64
	var writers sync.WaitGroup
	for _, spec := range shape {
		spec := spec
		captureBenchSendLoop(ctx, spec, &sent, func(packet *rtp.Packet) error {
			media := &protocol.CaptureTapMedia{TapID: 1, StreamID: spec.StreamID, ExtendedSequence: uint64(packet.SequenceNumber), Timestamp: packet.Timestamp, SSRC: packet.SSRC, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: spec.PayloadType, Payload: packet.Payload}
			if !writer.EnqueueMedia(media) {
				return errors.New("tap ring full")
			}
			return nil
		}, &writers)
	}
	var message captureBenchWire
	if err := input.Decode(&message); err != nil || message.Type != "stop" {
		cancel()
		return fmt.Errorf("benchmark stop: %w", err)
	}
	cancel()
	writers.Wait()
	_ = writer.Close()
	_ = conn.Close()
	captureBenchStopProfile(profile)
	captureBenchSendStats(captureBenchFinishStats(started, baseline, sent.Load(), started, nil))
	return nil
}
func runCaptureBenchTapCapture() error {
	input := json.NewDecoder(os.Stdin)
	output := json.NewEncoder(os.Stdout)
	path := os.Getenv("CAPTURE_BENCH_SOCKET")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(path); err == nil {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("tap socket did not appear")
		}
		time.Sleep(time.Millisecond)
	}
	started := time.Now()
	baseline := captureBenchMemNow()
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 1, TenantID: "tenant", EpisodeID: "episode", Epoch: 1, QueuePackets: 512})
	if err != nil {
		return err
	}
	shape := captureBenchShape()
	pulled := make([]captureplane.PulledCaptureTrack, 0, len(shape))
	byMID := map[string]captureBenchTrack{}
	for _, spec := range shape {
		track := captureBenchPulled(spec)
		pulled = append(pulled, track)
		byMID[spec.MID] = spec
	}
	if err := peer.RegisterTracks(pulled); err != nil {
		return err
	}
	if err := output.Encode(captureBenchWire{Type: "ready"}); err != nil {
		return err
	}
	client, err := captureBenchHTTPClient()
	if err != nil {
		return err
	}
	sink := newCaptureBenchSink(captureBenchInt64Env("CAPTURE_BENCH_CADENCE_MS", 10_000), 4, client, os.Getenv("CAPTURE_BENCH_UPLOAD"), started)
	profile, err := captureBenchStartProfile()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	var received atomic.Uint64
	var firstMu sync.Mutex
	var first time.Time
	var readers sync.WaitGroup
	for _, spec := range shape {
		spec := spec
		readers.Go(func() {
			track, err := peer.WaitForTrack(ctx, captureplane.ProviderReference(spec.MID))
			if err != nil {
				return
			}
			for {
				_ = track.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
				packet, _, err := track.ReadRTP()
				if err != nil {
					if isCaptureReadTimeout(err) {
						select {
						case <-ctx.Done():
							return
						default:
							continue
						}
					}
					return
				}
				firstMu.Lock()
				if first.IsZero() {
					first = time.Now()
				}
				firstMu.Unlock()
				received.Add(1)
				if err := sink.Add(spec, packet); err != nil {
					releaseCaptureRTP(track, packet)
					return
				}
				releaseCaptureRTP(track, packet)
			}
		})
	}
	var message captureBenchWire
	if err := input.Decode(&message); err != nil || message.Type != "stop" {
		cancel()
		return fmt.Errorf("benchmark stop: %w", err)
	}
	cancel()
	_ = peer.Close()
	readers.Wait()
	if err := sink.Finish(); err != nil {
		return err
	}
	firstMu.Lock()
	firstAt := first
	firstMu.Unlock()
	captureBenchStopProfile(profile)
	captureBenchSendStats(captureBenchFinishStats(started, baseline, received.Load(), firstAt, sink))
	return nil
}
