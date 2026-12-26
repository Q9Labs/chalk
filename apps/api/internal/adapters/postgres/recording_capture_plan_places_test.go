package postgres

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestWhoKeepsAPlaceWhenAPlanIsFull(t *testing.T) {
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	// Each name is an entry, in the order they joined.
	names := []string{
		"teacher, just stopped answering", "old entry of the returner", "older, gone longest", "gone a moment ago", "leaving",
		"quiet", "talking first", "talking second", "old entry that still shares", "returner", "no lease yet",
		"laptop that talks", "its silent phone", "closed tab of someone silent now", "teacher's laptop",
	}
	details := map[string]capturePlanEntry{
		"teacher, just stopped answering":  {teacher: true, gone: true, lastSeen: now.Add(10 * time.Second)},
		"old entry of the returner":        {joinedAgain: true, joinedAgainWithMedia: true, hasMedia: true},
		"older, gone longest":              {hasMedia: true, gone: true, lastSeen: now.Add(5 * time.Second)},
		"gone a moment ago":                {hasMedia: true, gone: true, lastSeen: now.Add(15 * time.Second)},
		"leaving":                          {hasMedia: true, gone: true, lastSeen: now.Add(8 * time.Second)},
		"quiet":                            {},
		"talking first":                    {hasMedia: true},
		"talking second":                   {hasMedia: true},
		"old entry that still shares":      {joinedAgain: true, joinedAgainWithMedia: true, sharing: true, hasMedia: true},
		"returner":                         {hasMedia: true},
		"no lease yet":                     {},
		"laptop that talks":                {joinedAgain: true, hasMedia: true},
		"its silent phone":                 {},
		"closed tab of someone silent now": {joinedAgain: true, hasMedia: true, gone: true, lastSeen: now.Add(15 * time.Second)},
		"teacher's laptop":                 {teacher: true, joinedAgain: true, joinedAgainWithMedia: true, hasMedia: true},
	}
	// From the first to keep a place to the first to lose it.
	want := []string{
		"old entry that still shares", "teacher's laptop", "teacher, just stopped answering",
		"talking first", "talking second", "returner", "laptop that talks", "quiet", "no lease yet", "its silent phone",
		"gone a moment ago", "leaving", "older, gone longest", "closed tab of someone silent now", "old entry of the returner",
	}

	var class capturePlanClass
	nameByID := make(map[utilities.ID]string)
	for index, name := range names {
		entry := details[name]
		entry.ParticipantSnapshot = captureplan.ParticipantSnapshot{ID: capturePlanID(t, fmt.Sprintf("00000000-0000-4000-8000-%012d", index+1)), JoinOrdinal: int64(index + 1)}
		nameByID[entry.ID] = name
		class.entries = append(class.entries, entry)
		class.tracks = append(class.tracks, captureplan.TrackSnapshot{ParticipantID: entry.ID, Source: captureplane.TrackSourceMicrophone})
	}
	for places := 1; places <= len(names); places++ {
		participants, tracks := class.recorded(places)
		var kept []string
		for _, participant := range participants {
			kept = append(kept, nameByID[participant.ID])
		}
		expected := slices.Clone(want[:places])
		slices.Sort(kept)
		slices.Sort(expected)
		if !slices.Equal(kept, expected) {
			t.Fatalf("with %d places the plan holds %q, want %q", places, kept, expected)
		}
		if len(tracks) != places {
			t.Fatalf("with %d places the plan has tracks of %d people", places, len(tracks))
		}
	}
}
