package recorderworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

func captureBenchAPI() *webrtc.API {
	engine := &webrtc.MediaEngine{}
	if err := engine.RegisterDefaultCodecs(); err != nil {
		panic(err)
	}
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	return webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings))
}
func captureBenchGatheredOffer(pc *webrtc.PeerConnection) (string, error) {
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return "", err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		return "", err
	}
	<-gathered
	return pc.LocalDescription().SDP, nil
}
func runCaptureBenchWebRTCSFU() error {
	input := json.NewDecoder(os.Stdin)
	output := json.NewEncoder(os.Stdout)
	api := captureBenchAPI()
	shape := captureBenchShape()
	peers := make([]*webrtc.PeerConnection, captureBenchClasses)
	tracks := make([]*webrtc.TrackLocalStaticRTP, len(shape))
	senders := make([]*webrtc.RTPSender, len(shape))
	offers := make([]string, captureBenchClasses)
	for class := 0; class < captureBenchClasses; class++ {
		pc, err := api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			return err
		}
		peers[class] = pc
		for index, spec := range shape {
			if spec.Class != class {
				continue
			}
			capability := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}
			if spec.Kind == captureplane.TrackKindVideo {
				capability = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
			}
			track, err := webrtc.NewTrackLocalStaticRTP(capability, spec.Track, spec.Owner)
			if err != nil {
				return err
			}
			sender, err := pc.AddTrack(track)
			if err != nil {
				return err
			}
			tracks[index], senders[index] = track, sender
		}
		offer, err := captureBenchGatheredOffer(pc)
		if err != nil {
			return err
		}
		offers[class] = offer
	}
	if err := output.Encode(captureBenchWire{Type: "offers", Offers: offers}); err != nil {
		return err
	}
	var message captureBenchWire
	if err := input.Decode(&message); err != nil || message.Type != "answers" || len(message.Answers) != captureBenchClasses {
		return fmt.Errorf("benchmark answers: %w", err)
	}
	for class, sdp := range message.Answers {
		if err := peers[class].SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
			return err
		}
	}
	if err := input.Decode(&message); err != nil || message.Type != "start" {
		return fmt.Errorf("benchmark start: %w", err)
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
	for index, spec := range shape {
		track := tracks[index]
		captureBenchSendLoop(ctx, spec, &sent, func(packet *rtp.Packet) error { return track.WriteRTP(packet) }, &writers)
	}
	// Pion's sender report path expects RTCP to be drained, as a real sender does.
	for _, sender := range senders {
		sender := sender
		writers.Go(func() {
			for {
				if _, _, err := sender.ReadRTCP(); err != nil {
					return
				}
			}
		})
	}
	if err := input.Decode(&message); err != nil || message.Type != "stop" {
		cancel()
		return fmt.Errorf("benchmark stop: %w", err)
	}
	cancel()
	for _, pc := range peers {
		_ = pc.Close()
	}
	writers.Wait()
	captureBenchStopProfile(profile)
	captureBenchSendStats(captureBenchFinishStats(started, baseline, sent.Load(), started, nil))
	return nil
}
func runCaptureBenchWebRTCCapture() error {
	input := json.NewDecoder(os.Stdin)
	output := json.NewEncoder(os.Stdout)
	api := captureBenchAPI()
	specs := captureBenchSpecMap()
	peers := make([]*webrtc.PeerConnection, captureBenchClasses)
	var received atomic.Uint64
	var firstMu sync.Mutex
	var first time.Time
	var readers sync.WaitGroup
	var sink atomic.Pointer[captureBenchSink]
	started := time.Now()
	stopCtx, stop := context.WithCancel(context.Background())
	defer stop()
	markFirst := func() {
		firstMu.Lock()
		if first.IsZero() {
			first = time.Now()
		}
		firstMu.Unlock()
	}
	for class := 0; class < captureBenchClasses; class++ {
		pc, err := api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			return err
		}
		peers[class] = pc
		pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
			spec, ok := specs[remote.ID()]
			if !ok {
				return
			}
			readers.Go(func() {
				for {
					_ = remote.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
					packet, _, err := remote.ReadRTP()
					if err != nil {
						if isCaptureReadTimeout(err) {
							select {
							case <-stopCtx.Done():
								return
							default:
								continue
							}
						}
						return
					}
					markFirst()
					received.Add(1)
					if current := sink.Load(); current != nil {
						if err := current.Add(spec, packet); err != nil {
							return
						}
					}
				}
			})
		})
	}
	var message captureBenchWire
	if err := input.Decode(&message); err != nil || message.Type != "offers" || len(message.Offers) != captureBenchClasses {
		return fmt.Errorf("benchmark offers: %w", err)
	}
	answers := make([]string, captureBenchClasses)
	for class, sdp := range message.Offers {
		if err := peers[class].SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
			return err
		}
		answer, err := peers[class].CreateAnswer(nil)
		if err != nil {
			return err
		}
		gathered := webrtc.GatheringCompletePromise(peers[class])
		if err := peers[class].SetLocalDescription(answer); err != nil {
			return err
		}
		<-gathered
		answers[class] = peers[class].LocalDescription().SDP
	}
	if err := output.Encode(captureBenchWire{Type: "answers", Answers: answers}); err != nil {
		return err
	}
	if err := input.Decode(&message); err != nil || message.Type != "start" {
		return fmt.Errorf("benchmark start: %w", err)
	}
	client, err := captureBenchHTTPClient()
	if err != nil {
		return err
	}
	sink.Store(newCaptureBenchSink(captureBenchInt64Env("CAPTURE_BENCH_CADENCE_MS", 10_000), 4, client, os.Getenv("CAPTURE_BENCH_UPLOAD"), started))
	baseline := captureBenchMemNow()
	profile, err := captureBenchStartProfile()
	if err != nil {
		return err
	}
	if err := input.Decode(&message); err != nil || message.Type != "stop" {
		return fmt.Errorf("benchmark stop: %w", err)
	}
	stop()
	for _, pc := range peers {
		_ = pc.Close()
	}
	readers.Wait()
	currentSink := sink.Load()
	if currentSink == nil {
		return errors.New("benchmark sink missing")
	}
	if err := currentSink.Finish(); err != nil {
		return err
	}
	firstMu.Lock()
	firstAt := first
	firstMu.Unlock()
	captureBenchStopProfile(profile)
	captureBenchSendStats(captureBenchFinishStats(started, baseline, received.Load(), firstAt, currentSink))
	return nil
}
