package config

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// remoteTracksOf is the most tracks one session receives from a call of n sessions that
// publish `cameras` cameras and a microphone each, plus a screen share and its audio.
// A capture is not a session, so it receives every one of the n.
func remoteTracksOf(n, cameras int) int { return n*(cameras+1) + 2 }

// callShapeLimits sets the per-session subscription limits from the call shape the node admits
// (SFU_MAX_EPISODE_PARTICIPANTS Participants with SFU_CAMERAS_PER_PARTICIPANT cameras each), and
// refuses a limit that would fail subscriptions of an admitted call: 32 for 16 Participants with 1
// camera. The default adds a stale subscription per other camera, as a republish leaves one: 47.
func (r *reader) callShapeLimits(cfg *Config) {
	member := remoteTracksOf(cfg.MaxEpisodeParticipants-1, cfg.CamerasPerParticipant)
	capture := remoteTracksOf(cfg.MaxEpisodeParticipants, cfg.CamerasPerParticipant)
	if cfg.MaxSubscriptionsPerSession == 0 {
		cfg.MaxSubscriptionsPerSession = member + (cfg.MaxEpisodeParticipants-1)*cfg.CamerasPerParticipant
	} else if cfg.MaxSubscriptionsPerSession < member {
		r.fail("SFU_MAX_SUBSCRIPTIONS_PER_SESSION", fmt.Errorf("%d cannot hold a call of %d Participants with %d cameras each, which needs %d; raise it or lower SFU_MAX_EPISODE_PARTICIPANTS or SFU_CAMERAS_PER_PARTICIPANT", cfg.MaxSubscriptionsPerSession, cfg.MaxEpisodeParticipants, cfg.CamerasPerParticipant, member))
	}
	if cfg.MaxCaptureSubscriptions == 0 {
		cfg.MaxCaptureSubscriptions = max(capture, 64)
	} else if cfg.MaxCaptureSubscriptions < capture {
		r.fail("SFU_MAX_CAPTURE_SUBSCRIPTIONS", fmt.Errorf("%d cannot hold a capture of %d Participants with %d cameras each, which needs %d", cfg.MaxCaptureSubscriptions, cfg.MaxEpisodeParticipants, cfg.CamerasPerParticipant, capture))
	}
}

type reader struct {
	lookup Lookup
	errs   []error
}

func (r *reader) fail(key string, err error) {
	r.errs = append(r.errs, fmt.Errorf("%s: %w", key, err))
}

func (r *reader) text(key, fallback string) string {
	if value, ok := r.lookup(key); ok && strings.TrimSpace(value) != "" {
		return strings.TrimSpace(value)
	}
	return fallback
}

func (r *reader) required(key string) string {
	value := r.text(key, "")
	if value == "" {
		r.fail(key, errors.New("is required"))
	}
	return value
}

func (r *reader) list(key string) []string {
	value := r.text(key, "")
	if value == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	for index := range parts {
		parts[index] = strings.TrimSpace(parts[index])
	}
	return parts
}

func (r *reader) boolean(key string, fallback bool) bool {
	value := r.text(key, "")
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		r.fail(key, err)
		return fallback
	}
	return parsed
}

func (r *reader) integer(key string, fallback, minimum, maximum int) int {
	value := r.text(key, "")
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < minimum || parsed > maximum {
		r.fail(key, fmt.Errorf("must be an integer from %d to %d", minimum, maximum))
		return fallback
	}
	return parsed
}

func (r *reader) duration(key string, fallback, minimum, maximum time.Duration) time.Duration {
	value := r.text(key, "")
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed < minimum || parsed > maximum {
		r.fail(key, fmt.Errorf("must be a duration from %s to %s", minimum, maximum))
		return fallback
	}
	return parsed
}
