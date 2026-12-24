package postgres

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// capturePlanMissedPing is half a presence lease. A connected browser renews its 120 second lease about every
// 40 seconds, so an entry with less than this left has missed a renewal.
const capturePlanMissedPing = time.Minute

type foldedCapturePlanParticipant struct {
	ParticipantID     string   `json:"participant_id"`
	DisplayName       string   `json:"display_name"`
	AdmissionRevision int64    `json:"admission_revision"`
	Capabilities      []string `json:"capabilities"`
}

type persistedCapturePlanParticipant struct {
	ParticipantID string `json:"participant_id"`
	Generation    int64  `json:"generation"`
	Status        string `json:"status"`
	// Identity is the same for every entry one person makes, for example after they closed the tab and came back.
	Identity     *string    `json:"identity"`
	PresentUntil *time.Time `json:"present_until"`
}

// capturePlanClass is everyone in the class, which can be more than one plan holds.
type capturePlanClass struct {
	entries []capturePlanEntry
	tracks  []captureplan.TrackSnapshot
}

type capturePlanEntry struct {
	captureplan.ParticipantSnapshot
	teacher, sharing, hasMedia, leaving bool
	// A later entry of the same person exists, and one with sound or picture on.
	joinedAgain, joinedAgainWithMedia bool
	presentUntil                      *time.Time
}

func readCapturePlanClass(source sqlc.GetRecordingCapturePlanSourceRow, folded []foldedCapturePlanParticipant) (capturePlanClass, error) {
	var persisted []persistedCapturePlanParticipant
	if err := strictCapturePlanJSON(source.EpisodeParticipants, &persisted); err != nil {
		return capturePlanClass{}, fmt.Errorf("decode capture plan participants: %w", captureplan.ErrInvalidPlan)
	}
	participants, generations, err := capturePlanParticipants(folded, persisted)
	if err != nil {
		return capturePlanClass{}, err
	}
	var publications []persistedCapturePlanPublication
	if err := strictCapturePlanJSON(source.ProviderPublications, &publications); err != nil {
		return capturePlanClass{}, fmt.Errorf("decode capture plan publications: %w", captureplan.ErrInvalidPlan)
	}
	tracks, err := capturePlanTracks(publications, generations)
	if err != nil {
		return capturePlanClass{}, err
	}

	persistedByID := make(map[string]persistedCapturePlanParticipant, len(persisted))
	for _, participant := range persisted {
		persistedByID[participant.ParticipantID] = participant
	}
	latestJoin, latestMediaJoin := make(map[string]int64), make(map[string]int64)
	entries := make([]capturePlanEntry, 0, len(participants))
	for index, participant := range participants {
		stored := persistedByID[participant.ID.String()]
		entry := capturePlanEntry{
			ParticipantSnapshot: participant,
			teacher:             slices.Contains(folded[index].Capabilities, "endEpisode"),
			leaving:             stored.Status == "leaving", presentUntil: stored.PresentUntil,
			hasMedia: slices.ContainsFunc(tracks, func(track captureplan.TrackSnapshot) bool { return track.ParticipantID == participant.ID }),
			sharing: slices.ContainsFunc(tracks, func(track captureplan.TrackSnapshot) bool {
				return track.ParticipantID == participant.ID && track.Source == captureplane.TrackSourceScreen
			}),
		}
		entries = append(entries, entry)
		if stored.Identity == nil {
			continue
		}
		latestJoin[*stored.Identity] = max(latestJoin[*stored.Identity], participant.JoinOrdinal)
		if entry.hasMedia {
			latestMediaJoin[*stored.Identity] = max(latestMediaJoin[*stored.Identity], participant.JoinOrdinal)
		}
	}
	for index := range entries {
		if identity := persistedByID[entries[index].ID.String()].Identity; identity != nil {
			entries[index].joinedAgain = entries[index].JoinOrdinal < latestJoin[*identity]
			entries[index].joinedAgainWithMedia = entries[index].JoinOrdinal < latestMediaJoin[*identity]
		}
	}
	return capturePlanClass{entries: entries, tracks: tracks}, nil
}

// recorded is who and what goes into a plan with this many places. Whoever shares a screen comes first, then the
// teacher, then people who are here, then people whose browser stopped answering with the longest gone last, and at
// the end old entries of someone who joined again. Of the people who are here, those with sound or picture on come
// first, and then those who joined first, so the choice stays the same while nobody comes, goes or turns media on.
func (class capturePlanClass) recorded(places int, now time.Time) ([]captureplan.ParticipantSnapshot, []captureplan.TrackSnapshot) {
	entries := slices.Clone(class.entries)
	if len(entries) > places {
		slices.SortFunc(entries, func(a, b capturePlanEntry) int { return compareCapturePlanEntries(a, b, now) })
		entries = entries[:places]
	}
	participants := make([]captureplan.ParticipantSnapshot, 0, len(entries))
	hasPlace := make(map[utilities.ID]bool, len(entries))
	for _, entry := range entries {
		participants = append(participants, entry.ParticipantSnapshot)
		hasPlace[entry.ID] = true
	}
	tracks := slices.DeleteFunc(slices.Clone(class.tracks), func(track captureplan.TrackSnapshot) bool { return !hasPlace[track.ParticipantID] })
	return participants, tracks
}

func compareCapturePlanEntries(a, b capturePlanEntry, now time.Time) int {
	if order := cmp.Compare(a.rank(now), b.rank(now)); order != 0 {
		return order
	}
	if a.rank(now) == capturePlanRankReplaced {
		return cmp.Compare(b.JoinOrdinal, a.JoinOrdinal)
	}
	if a.gone(now) && b.gone(now) {
		if order := b.lastSeen().Compare(a.lastSeen()); order != 0 {
			return order
		}
	}
	return cmp.Or(trueFirst(b.gone(now), a.gone(now)), trueFirst(a.hasMedia, b.hasMedia), cmp.Compare(a.JoinOrdinal, b.JoinOrdinal))
}

func trueFirst(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return -1
	default:
		return 1
	}
}

const (
	capturePlanRankSharing = iota
	capturePlanRankTeacher
	capturePlanRankHere
	capturePlanRankGone
	capturePlanRankReplaced
)

func (entry capturePlanEntry) rank(now time.Time) int {
	switch {
	case entry.sharing && !entry.gone(now):
		return capturePlanRankSharing
	case entry.teacher && (!entry.replaced(now) || (entry.hasMedia && !entry.gone(now))):
		return capturePlanRankTeacher // on two devices at once, the teacher keeps both
	case entry.replaced(now):
		return capturePlanRankReplaced
	case entry.gone(now):
		return capturePlanRankGone
	default:
		return capturePlanRankHere
	}
}

// replaced is an old entry of someone who joined again. A closed tab and a second device look the same for about a
// minute, so an entry with sound or picture on is not replaced by a silent one while it is connected.
func (entry capturePlanEntry) replaced(now time.Time) bool {
	return entry.joinedAgain && (!entry.hasMedia || entry.joinedAgainWithMedia || entry.gone(now))
}

func (entry capturePlanEntry) gone(now time.Time) bool {
	return entry.leaving || (entry.presentUntil != nil && entry.presentUntil.Before(now.Add(capturePlanMissedPing)))
}

func (entry capturePlanEntry) lastSeen() time.Time {
	if entry.presentUntil == nil {
		return time.Time{}
	}
	return *entry.presentUntil
}

// noteWhoIsLeftOut writes into the Recording's metadata which people were here with sound or picture on while the
// plan had no place for them. Someone who closed the tab is not left out, and neither is the old entry of someone who
// came back.
func noteWhoIsLeftOut(ctx context.Context, queries recordingCapturePlanQuerier, source sqlc.GetRecordingCapturePlanSourceRow, plan captureplan.Plan, now time.Time) error {
	planned := plan.Participants()
	if len(planned) < plan.ParticipantLimit() {
		return nil
	}
	var folded foldedCapturePlanState
	if err := json.Unmarshal(source.EpisodeFoldedState, &folded); err != nil {
		return fmt.Errorf("decode capture plan folded state: %w", captureplan.ErrInvalidPlan)
	}
	class, err := readCapturePlanClass(source, folded.Participants)
	if err != nil {
		return err
	}
	var leftOut []string
	for _, entry := range class.entries {
		hasPlace := slices.ContainsFunc(planned, func(participant captureplan.ParticipantSnapshot) bool { return participant.ID == entry.ID })
		if !hasPlace && entry.hasMedia && !entry.replaced(now) && !entry.gone(now) {
			leftOut = append(leftOut, entry.ID.String())
		}
	}
	if len(leftOut) == 0 {
		return nil
	}
	if err := queries.NoteRecordingParticipantsLeftOut(ctx, sqlc.NoteRecordingParticipantsLeftOutParams{
		RecordingID: source.RecordingID, ParticipantIds: leftOut,
	}); err != nil {
		return fmt.Errorf("note who the recording leaves out: %w", err)
	}
	return nil
}
