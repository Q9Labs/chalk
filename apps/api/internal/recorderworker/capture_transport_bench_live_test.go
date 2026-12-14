package recorderworker

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// runCaptureBenchTapLive is the colocated worker's media path against a real SFU: one tap per class, as one capture
// attempt each, reading every track the SFU's class generator published (CAPTURE_BENCH_TRACKS, written by
// features/media/sfu/tests with SFU_LIVE_TRACKS) into ten-second bundles that are sealed, encrypted and uploaded to
// CAPTURE_BENCH_UPLOAD. It runs for CAPTURE_BENCH_SECONDS and prints its stats.
func runCaptureBenchTapLive() error {
	type liveTrack struct{ Tenant, Episode, Owner, Track, Source, Kind string }
	file, err := os.Open(os.Getenv("CAPTURE_BENCH_TRACKS"))
	if err != nil {
		return err
	}
	classes := map[string]int{}
	var order []liveTrack
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		var track liveTrack
		if err := json.Unmarshal(scanner.Bytes(), &track); err != nil {
			return err
		}
		if _, seen := classes[track.Episode]; !seen {
			if len(classes) == captureBenchClasses {
				return errors.New("more classes than the bench sink holds")
			}
			classes[track.Episode] = len(classes)
		}
		order = append(order, track)
	}
	_ = file.Close()
	seconds, err := strconv.Atoi(os.Getenv("CAPTURE_BENCH_SECONDS"))
	if err != nil {
		return err
	}
	client, err := captureBenchHTTPClient()
	if err != nil {
		return err
	}
	started := time.Now()
	baseline := captureBenchMemNow()
	sink := newCaptureBenchSink(10_000, 1, client, os.Getenv("CAPTURE_BENCH_UPLOAD"), started)
	ctx, cancel := context.WithCancel(context.Background())
	var received atomic.Uint64
	var readers sync.WaitGroup
	var peers []*LocalTapPeer
	for episode, class := range classes {
		var tenant string
		var specs []captureBenchTrack
		var pulled []captureplane.PulledCaptureTrack
		for _, track := range order {
			if track.Episode != episode {
				continue
			}
			tenant = track.Tenant
			spec := captureBenchTrack{Class: class, Owner: track.Owner, Track: track.Owner + "/" + track.Track, MID: strconv.Itoa(len(specs)), Source: captureplane.TrackSource(track.Source), Kind: captureplane.TrackKind(track.Kind), Codec: "vp8"}
			if spec.Kind == captureplane.TrackKindAudio {
				spec.Codec = "opus"
			}
			specs = append(specs, spec)
			pull := captureBenchPulled(spec)
			pull.TrackReference = captureplane.ProviderReference(track.Track)
			pulled = append(pulled, pull)
		}
		peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: os.Getenv("CAPTURE_BENCH_SOCKET"), TapID: uint32(class + 1), TenantID: tenant, EpisodeID: episode, Epoch: 1, QueuePackets: 512})
		if err != nil {
			cancel()
			return err
		}
		peers = append(peers, peer)
		if err := peer.RegisterTracks(pulled); err != nil {
			cancel()
			return err
		}
		for _, spec := range specs {
			readers.Go(func() {
				track, err := peer.WaitForTrack(ctx, captureplane.ProviderReference(spec.MID))
				if err != nil {
					return
				}
				for {
					_ = track.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
					packet, _, err := track.ReadRTP()
					if err != nil {
						if isCaptureReadTimeout(err) && ctx.Err() == nil {
							continue
						}
						return
					}
					received.Add(1)
					addErr := sink.Add(spec, packet)
					releaseCaptureRTP(track, packet)
					if addErr != nil {
						return
					}
				}
			})
		}
	}
	time.Sleep(time.Duration(seconds) * time.Second)
	cancel()
	for _, peer := range peers {
		_ = peer.Close()
	}
	readers.Wait()
	if err := sink.Finish(); err != nil {
		return err
	}
	captureBenchSendStats(captureBenchFinishStats(started, baseline, received.Load(), started, sink))
	return nil
}
