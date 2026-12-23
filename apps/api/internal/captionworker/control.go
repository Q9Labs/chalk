package captionworker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
)

// workLimit bounds the list of calls the worker reads into memory.
const workLimit = 4 << 20

// HTTPControl talks to the API's private worker listener. Client carries the
// worker's mTLS certificate and a timeout.
type HTTPControl struct {
	Base   *url.URL
	Client *http.Client
}

func (c HTTPControl) Work(ctx context.Context) ([]livecaptions.Call, error) {
	var work struct {
		Calls []livecaptions.Call `json:"calls"`
	}
	err := c.do(ctx, http.MethodGet, "work", nil, func(response *http.Response) error {
		if response.StatusCode != http.StatusOK {
			return fmt.Errorf("caption work answered %s", response.Status)
		}
		if err := json.NewDecoder(io.LimitReader(response.Body, workLimit)).Decode(&work); err != nil {
			return fmt.Errorf("decode caption work: %w", err)
		}
		return nil
	})
	return work.Calls, err
}

func (c HTTPControl) Publish(ctx context.Context, update livecaptions.Update) error {
	body, err := json.Marshal(update)
	if err != nil {
		return fmt.Errorf("encode captions: %w", err)
	}
	return c.do(ctx, http.MethodPost, "updates", body, func(response *http.Response) error {
		switch response.StatusCode {
		case http.StatusNoContent:
			return nil
		case http.StatusNotFound:
			return livecaptions.ErrUnknownCall
		default:
			return fmt.Errorf("caption updates answered %s", response.Status)
		}
	})
}

func (c HTTPControl) do(ctx context.Context, method, path string, body []byte, read func(*http.Response) error) error {
	request, err := http.NewRequestWithContext(ctx, method, c.Base.JoinPath("internal/v1/live-captions", path).String(), bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build caption request: %w", err)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := c.Client.Do(request)
	if err != nil {
		return fmt.Errorf("reach caption control: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	return read(response)
}
