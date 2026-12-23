package captionworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/coder/websocket"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
)

const (
	// SonioxURL is the default region. Soniox also runs EU and Japan endpoints.
	SonioxURL   = "wss://stt-rt.soniox.com/transcribe-websocket"
	sonioxModel = "stt-rt-v6"

	sonioxDialTimeout   = 5 * time.Second
	sonioxWriteTimeout  = 5 * time.Second
	sonioxFinishTimeout = 10 * time.Second
	sonioxMessageLimit  = 1 << 20
)

// Soniox transcribes and translates in one stream per target language.
type Soniox struct {
	URL string
	Key string
}

type sonioxStart struct {
	Model                  string             `json:"model"`
	AudioFormat            string             `json:"audio_format"`
	SampleRate             int                `json:"sample_rate"`
	Channels               int                `json:"num_channels"`
	LanguageHints          []string           `json:"language_hints"`
	LanguageIdentification bool               `json:"enable_language_identification"`
	EndpointDetection      bool               `json:"enable_endpoint_detection"`
	MaxEndpointDelay       int                `json:"max_endpoint_delay_ms"`
	Translation            *sonioxTranslation `json:"translation,omitempty"`
}

type sonioxTranslation struct {
	Type   string `json:"type"`
	Target string `json:"target_language"`
}

type sonioxResponse struct {
	Tokens       []sonioxToken `json:"tokens"`
	Finished     bool          `json:"finished"`
	ErrorCode    int           `json:"error_code"`
	ErrorType    string        `json:"error_type"`
	ErrorMessage string        `json:"error_message"`
}

func (s Soniox) Transcribe(ctx context.Context, target livecaptions.Language, audio <-chan []byte, heard func(Phrase)) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	connection, err := s.open(ctx, target)
	if err != nil {
		return err
	}
	defer func() { _ = connection.CloseNow() }()

	sent := make(chan error, 1)
	go func() { sent <- sonioxSend(ctx, connection, audio) }()
	read := make(chan error, 1)
	go func() { read <- sonioxRead(ctx, connection, heard) }()

	select {
	case err := <-read:
		return err
	case sendErr := <-sent:
		// The last words follow the end of the audio, and a refusal follows a failed send.
		// Neither may hold the stream open for ever.
		timeout := time.NewTimer(sonioxFinishTimeout)
		defer timeout.Stop()
		select {
		case err := <-read:
			if err != nil {
				return errors.Join(err, sendErr)
			}
			return nil
		case <-timeout.C:
			cancel()
			<-read
			return errors.Join(errors.New("soniox did not finish the stream"), sendErr)
		}
	}
}

func (s Soniox) open(ctx context.Context, target livecaptions.Language) (*websocket.Conn, error) {
	start := sonioxStart{
		Model: sonioxModel, AudioFormat: "pcm_s16le", SampleRate: SampleRate, Channels: 1,
		LanguageHints:          []string{string(livecaptions.English), string(livecaptions.Urdu), string(livecaptions.Arabic)},
		LanguageIdentification: true, EndpointDetection: true, MaxEndpointDelay: 1000,
	}
	if target != livecaptions.Original {
		start.Translation = &sonioxTranslation{Type: "one_way", Target: string(target)}
	}
	body, err := json.Marshal(start)
	if err != nil {
		return nil, fmt.Errorf("encode Soniox start: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, sonioxDialTimeout)
	defer cancel()
	connection, response, err := websocket.Dial(ctx, s.URL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + s.Key}}})
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		return nil, fmt.Errorf("open Soniox stream: %w", err)
	}
	connection.SetReadLimit(sonioxMessageLimit)
	if err := sonioxWrite(ctx, connection, websocket.MessageText, body); err != nil {
		_ = connection.CloseNow()
		return nil, err
	}
	return connection, nil
}

func sonioxSend(ctx context.Context, connection *websocket.Conn, audio <-chan []byte) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case chunk, open := <-audio:
			if !open {
				// An empty text message asks for the remaining words and then ends the stream.
				return sonioxWrite(ctx, connection, websocket.MessageText, nil)
			}
			if err := sonioxWrite(ctx, connection, websocket.MessageBinary, chunk); err != nil {
				return err
			}
		}
	}
}

func sonioxWrite(ctx context.Context, connection *websocket.Conn, kind websocket.MessageType, body []byte) error {
	ctx, cancel := context.WithTimeout(ctx, sonioxWriteTimeout)
	defer cancel()
	if err := connection.Write(ctx, kind, body); err != nil {
		return fmt.Errorf("send to Soniox: %w", err)
	}
	return nil
}

func sonioxRead(ctx context.Context, connection *websocket.Conn, heard func(Phrase)) error {
	var phrase sonioxPhrase
	for {
		_, body, err := connection.Read(ctx)
		if err != nil {
			return fmt.Errorf("read from Soniox: %w", err)
		}
		var response sonioxResponse
		if err := json.Unmarshal(body, &response); err != nil {
			return fmt.Errorf("decode Soniox response: %w", err)
		}
		if response.ErrorCode != 0 {
			return fmt.Errorf("soniox refused the stream: %d %s: %s", response.ErrorCode, response.ErrorType, response.ErrorMessage)
		}
		phrase.add(response.Tokens, heard)
		if response.Finished {
			phrase.finish(heard)
			return nil
		}
	}
}
