package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	// liveCaptionStreamLifetime ends a stream so the browser opens the next one with a
	// fresh credential, and a participant who was removed stops receiving captions.
	liveCaptionStreamLifetime = 2 * time.Minute
	// liveCaptionHeartbeat keeps proxies from closing a stream while nobody speaks.
	liveCaptionHeartbeat = 15 * time.Second
)

// LiveCaptionViewers opens caption streams for participants.
type LiveCaptionViewers interface {
	Allows(spaceID utilities.ID) bool
	Watch(tenantID, spaceID, episodeID, workerID utilities.ID, language livecaptions.Language) (*livecaptions.Viewer, error)
}

// LiveCaptionsOptions is empty unless an operator listed at least one Space for live captions.
type LiveCaptionsOptions struct {
	Viewers  LiveCaptionViewers
	Work     LiveCaptionWork
	Verifier RecorderWorkerVerifier
	WorkerOf func(node string) utilities.ID
}

func liveCaptionsGroup(options Options) routeGroup {
	return routeGroup{
		middleware: []func(http.Handler) http.Handler{requireParticipantMedia(options.ParticipantMediaVerify, options.ParticipantMediaActive)},
		endpoints:  []RouteEndpoint{liveCaptionsEndpoint(options.LiveCaptions.Viewers, options.Episodes, options.LiveCaptions.WorkerOf)},
	}
}

func decodeLiveCaptionsLanguage(r *http.Request) (livecaptions.Language, error) {
	language := livecaptions.Language(r.URL.Query().Get("language"))
	if !language.Valid() {
		return "", apiErrorInvalidRequest
	}
	return language, nil
}

// liveCaptionsEndpoint streams captions to one participant as server-sent events. It is a prototype for
// Chalk's own web app, so NewRouter mounts it outside the published route contract. The media credential
// names the call. workerOf names the caption worker beside an SFU node.
func liveCaptionsEndpoint(viewers LiveCaptionViewers, episodes EpisodeLookup, workerOf func(node string) utilities.ID) Endpoint[livecaptions.Language, *livecaptions.Viewer] {
	return Get("/v1/live-captions", "watchLiveCaptions",
		decodeLiveCaptionsLanguage,
		func(ctx context.Context, language livecaptions.Language) (*livecaptions.Viewer, error) {
			subject, ok := accessgrants.SubjectFromContext(ctx)
			if !ok {
				return nil, apiErrorUnauthenticated
			}
			if !viewers.Allows(subject.SpaceID) {
				return nil, livecaptions.ErrOff
			}
			episode, err := episodes.GetEpisode(ctx, subject.TenantID, subject.SpaceID, subject.EpisodeID)
			if err != nil {
				return nil, err
			}
			binding, _, err := episode.MediaPlaneBinding()
			if err != nil {
				return nil, err
			}
			if binding == nil || binding.Node == "" {
				return nil, apiErrorServiceUnavailable
			}
			return viewers.Watch(subject.TenantID, subject.SpaceID, subject.EpisodeID, workerOf(binding.Node), language)
		}).Needs(episodes).Auth(APIAuthParticipantMedia).RateLimit(authenticatedReadRateLimit).
		ErrorRules(errorRules{ruleFor(apiErrorSpaceNotFound, livecaptions.ErrOff)}, episodeLifecycleRules).
		WriteWith(writeLiveCaptions)
}

func writeLiveCaptions(w http.ResponseWriter, r *http.Request, status int, viewer *livecaptions.Viewer) {
	defer viewer.Close()
	stream := http.NewResponseController(w)
	// The server's read and write limits suit short requests and would cut the stream after seconds.
	if stream.SetReadDeadline(time.Time{}) != nil || stream.SetWriteDeadline(time.Time{}) != nil {
		writeServiceUnavailable(w)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(status)

	ended := time.NewTimer(liveCaptionStreamLifetime)
	defer ended.Stop()
	heartbeat := time.NewTicker(liveCaptionHeartbeat)
	defer heartbeat.Stop()
	message := []byte(": open\n\n")
	for {
		if _, err := w.Write(message); err != nil {
			return
		}
		if err := stream.Flush(); err != nil {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-ended.C:
			return
		case <-heartbeat.C:
			message = []byte(": still open\n\n")
		case update, open := <-viewer.Updates:
			if !open {
				return
			}
			body, err := json.Marshal(update)
			if err != nil {
				return
			}
			message = append(append([]byte("data: "), body...), "\n\n"...)
		}
	}
}
