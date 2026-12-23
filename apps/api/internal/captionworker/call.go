package captionworker

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	// tapID names the only tap on a connection, because every call has its own.
	tapID           = 1
	tapWriteTimeout = 5 * time.Second
	tapRetry        = time.Second
)

// captionedCall reads the microphones of one call from the SFU tap.
type captionedCall struct {
	tapPath  string
	provider *guardedProvider
	outbox   *outbox
	logger   *slog.Logger

	mu         sync.Mutex
	call       livecaptions.Call
	connection net.Conn
}

func (c *captionedCall) update(call livecaptions.Call) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.call = call
	if c.connection != nil {
		if err := c.askForMicrophones(); err != nil {
			// The reader sees the closed connection and opens a new one.
			_ = c.connection.Close()
		}
	}
}

// askForMicrophones names every microphone each time. The SFU adds only the ones it does not send yet.
func (c *captionedCall) askForMicrophones() error {
	if len(c.call.Microphones) == 0 {
		return nil
	}
	start := protocol.CaptureTapStart{TapID: tapID, TenantID: c.call.TenantID.String(), EpisodeID: c.call.EpisodeID.String()}
	for _, microphone := range c.call.Microphones {
		start.Tracks = append(start.Tracks, protocol.CaptureTapTrackSelector{
			Owner: microphone.Owner, Track: microphone.Track,
			Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto,
		})
	}
	frames, err := protocol.EncodeCaptureTapStart(start)
	if err != nil {
		return fmt.Errorf("encode tap request: %w", err)
	}
	if err := c.connection.SetWriteDeadline(time.Now().Add(tapWriteTimeout)); err != nil {
		return fmt.Errorf("limit tap request: %w", err)
	}
	if err := protocol.WriteCaptureTapFrame(c.connection, frames...); err != nil {
		return fmt.Errorf("send tap request: %w", err)
	}
	return nil
}

func (c *captionedCall) languages() []livecaptions.Language {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.call.Languages
}

func (c *captionedCall) participant(begin protocol.CaptureTapTrackBegin) (utilities.ID, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, microphone := range c.call.Microphones {
		if microphone.Owner == begin.Owner && microphone.Track == begin.Track {
			return microphone.ParticipantID, true
		}
	}
	return utilities.ID{}, false
}

// run reads the tap until ctx ends, and opens it again when the SFU closes it.
func (c *captionedCall) run(ctx context.Context) {
	for {
		if err := c.read(ctx); err != nil && ctx.Err() == nil {
			c.logger.Warn("captions lost the SFU tap, opening it again", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(tapRetry):
		}
	}
}

func (c *captionedCall) read(ctx context.Context) error {
	connection, err := (&net.Dialer{Timeout: tapWriteTimeout}).DialContext(ctx, "unix", c.tapPath)
	if err != nil {
		return fmt.Errorf("open SFU tap: %w", err)
	}
	defer context.AfterFunc(ctx, func() { _ = connection.Close() })()
	speakers := map[uint32]*speaker{}
	defer func() {
		c.mu.Lock()
		c.connection = nil
		c.mu.Unlock()
		_ = connection.Close()
		for _, speaking := range speakers {
			close(speaking.packets)
		}
	}()
	c.mu.Lock()
	c.connection = connection
	err = c.askForMicrophones()
	c.mu.Unlock()
	if err != nil {
		return err
	}
	frames := protocol.NewCaptureTapFrameReader(connection)
	for {
		kind, payload, err := frames.Read()
		if err != nil {
			return fmt.Errorf("read SFU tap: %w", err)
		}
		if err := c.receive(ctx, speakers, kind, payload); err != nil {
			return err
		}
	}
}

func (c *captionedCall) receive(ctx context.Context, speakers map[uint32]*speaker, kind byte, payload []byte) error {
	switch kind {
	case protocol.CaptureTapFrameTrackBegin:
		begin, err := protocol.DecodeCaptureTapTrackBegin(payload)
		if err != nil {
			return fmt.Errorf("decode tap track: %w", err)
		}
		participantID, known := c.participant(begin)
		if !known || begin.Codec != protocol.CaptureTapCodecOpus {
			return nil
		}
		speaking := &speaker{participantID: participantID, packets: make(chan []byte, waitingPackets), languages: c.languages, provider: c.provider, outbox: c.outbox, logger: c.logger, callContext: ctx}
		speakers[begin.StreamID] = speaking
		go func() {
			if err := speaking.run(ctx); err != nil {
				c.logger.Error("captions stopped for one speaker", "error", err)
			}
		}()
	case protocol.CaptureTapFrameMedia:
		media, err := protocol.DecodeCaptureTapMedia(payload)
		if err != nil {
			return fmt.Errorf("decode tap media: %w", err)
		}
		if speaking := speakers[media.StreamID]; speaking != nil && len(media.Payload) > 0 {
			select {
			case speaking.packets <- append([]byte(nil), media.Payload...):
			default:
			}
		}
	case protocol.CaptureTapFrameTrackEnd:
		end, err := protocol.DecodeCaptureTapTrackEnd(payload)
		if err != nil {
			return fmt.Errorf("decode tap track end: %w", err)
		}
		if speaking := speakers[end.StreamID]; speaking != nil {
			close(speaking.packets)
			delete(speakers, end.StreamID)
		}
	default:
		return errors.New("SFU tap sent an unknown frame")
	}
	return nil
}
