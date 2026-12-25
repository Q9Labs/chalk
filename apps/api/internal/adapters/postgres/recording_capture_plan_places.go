package postgres

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const leftOutNoteTimeout = 2 * time.Second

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
	// The rest is read only for a class with more entries than a plan holds. Identity is the same for every entry one
	// person makes, for example after they closed the tab and came back.
	Identity string    `json:"identity"`
	LastSeen time.Time `json:"last_seen"`
	Gone     bool      `json:"gone"`
	Noted    bool      `json:"noted"`
}

// readCrowdedCapturePlanEntries adds to the source who everyone is and when they were last seen, if the class has more
// entries than a plan holds, and reports whether it has.
func readCrowdedCapturePlanEntries(ctx context.Context, queries recordingCapturePlanQuerier, source *sqlc.GetRecordingCapturePlanSourceRow) (bool, error) {
	var participants []persistedCapturePlanParticipant
	if strictCapturePlanJSON(source.EpisodeParticipants, &participants) != nil || len(participants) <= recordingpipeline.MaximumEpisodeParticipants {
		return false, nil // building the plan reports a source it cannot read
	}
	indexes := make(map[string]int, len(participants))
	ids := make([]pgtype.UUID, 0, len(participants))
	for index, participant := range participants {
		indexes[participant.ParticipantID] = index
		ids = append(ids, uuidString(participant.ParticipantID))
	}
	rows, err := queries.GetRecordingCapturePlanEntries(ctx, sqlc.GetRecordingCapturePlanEntriesParams{RecordingID: source.RecordingID, ParticipantIds: ids})
	if err != nil {
		return false, fmt.Errorf("read who is in a crowded class: %w", err)
	}
	for _, row := range rows {
		index, exists := indexes[utilities.IDFromBytes(row.ID.Bytes).String()]
		if !exists {
			continue
		}
		if row.Identity.Valid {
			participants[index].Identity = utilities.IDFromBytes(row.Identity.Bytes).String()
		}
		participants[index].LastSeen, participants[index].Gone, participants[index].Noted = row.LastSeen.Time, row.Gone, row.Noted
	}
	source.EpisodeParticipants, err = json.Marshal(participants)
	return true, err
}

// capturePlanClass is everyone in the class, which can be more than one plan holds.
type capturePlanClass struct {
	entries []capturePlanEntry
	tracks  []captureplan.TrackSnapshot
}

type capturePlanEntry struct {
	captureplan.ParticipantSnapshot
	teacher, sharing, hasMedia, gone, noted bool
	// A later entry of the same person exists, and one with sound or picture on.
	joinedAgain, joinedAgainWithMedia bool
	lastSeen                          time.Time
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
			gone:                stored.Gone, noted: stored.Noted, lastSeen: stored.LastSeen,
			hasMedia: slices.ContainsFunc(tracks, func(track captureplan.TrackSnapshot) bool { return track.ParticipantID == participant.ID }),
			sharing: slices.ContainsFunc(tracks, func(track captureplan.TrackSnapshot) bool {
				return track.ParticipantID == participant.ID && track.Source == captureplane.TrackSourceScreen
			}),
		}
		entries = append(entries, entry)
		latestJoin[stored.Identity] = max(latestJoin[stored.Identity], participant.JoinOrdinal)
		if entry.hasMedia {
			latestMediaJoin[stored.Identity] = max(latestMediaJoin[stored.Identity], participant.JoinOrdinal)
		}
	}
	for index := range entries {
		if identity := persistedByID[entries[index].ID.String()].Identity; identity != "" {
			entries[index].joinedAgain = entries[index].JoinOrdinal < latestJoin[identity]
			entries[index].joinedAgainWithMedia = entries[index].JoinOrdinal < latestMediaJoin[identity]
		}
	}
	return capturePlanClass{entries: entries, tracks: tracks}, nil
}

// recorded is who and what goes into a plan with this many places. Whoever shares a screen comes first, then the
// teacher, then people who are here, then people whose browser stopped answering with the longest gone last, and at
// the end old entries of someone who joined again. Of the people who are here, those with sound or picture on come
// first, and then those who joined first. No two entries joined at the same revision, so there is never a tie, and while
// only time passes the choice changes once at most for each person: when they are gone.
func (class capturePlanClass) recorded(places int) ([]captureplan.ParticipantSnapshot, []captureplan.TrackSnapshot) {
	entries := slices.Clone(class.entries)
	if len(entries) > places {
		slices.SortFunc(entries, compareCapturePlanEntries)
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

func compareCapturePlanEntries(a, b capturePlanEntry) int {
	if order := cmp.Compare(a.rank(), b.rank()); order != 0 {
		return order
	}
	if a.rank() == capturePlanRankReplaced {
		return cmp.Compare(b.JoinOrdinal, a.JoinOrdinal)
	}
	if a.gone && b.gone {
		if order := b.lastSeen.Compare(a.lastSeen); order != 0 {
			return order
		}
	}
	return cmp.Or(trueFirst(b.gone, a.gone), trueFirst(a.hasMedia, b.hasMedia), cmp.Compare(a.JoinOrdinal, b.JoinOrdinal))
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

func (entry capturePlanEntry) rank() int {
	switch {
	case entry.sharing && !entry.gone:
		return capturePlanRankSharing
	case entry.teacher && (!entry.replaced() || (entry.hasMedia && !entry.gone)):
		return capturePlanRankTeacher // on two devices at once, the teacher keeps both
	case entry.replaced():
		return capturePlanRankReplaced
	case entry.gone:
		return capturePlanRankGone
	default:
		return capturePlanRankHere
	}
}

// replaced is an old entry of someone who joined again. A closed tab and a second device look the same until
// the old lease runs out, so an entry with sound or picture on is not replaced by a silent one while it is connected.
func (entry capturePlanEntry) replaced() bool {
	return entry.joinedAgain && (!entry.hasMedia || entry.joinedAgainWithMedia || entry.gone)
}

// noteWhoIsLeftOut writes into the Recording's metadata who is here with sound or picture on and has no place. Someone
// who closed the tab is not left out, and neither is the old entry of someone who came back. A plan never waits for
// the note and never fails with it: one note at a time is written beside the plan, on a connection of its own, and
// whoever is still missing from the list is noted at a later read.
func (r RecordingCapturePlanRepository) noteWhoIsLeftOut(ctx context.Context, source sqlc.GetRecordingCapturePlanSourceRow) {
	leftOut := whoToNoteAsLeftOut(source)
	if len(leftOut) == 0 {
		return
	}
	select {
	case r.noting <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-r.noting }()
		note, cancel := context.WithTimeout(context.WithoutCancel(ctx), leftOutNoteTimeout)
		defer cancel()
		if err := r.queries.NoteRecordingParticipantsLeftOut(note, sqlc.NoteRecordingParticipantsLeftOutParams{
			RecordingID: source.RecordingID, ParticipantIds: leftOut,
		}); err != nil {
			slog.WarnContext(note, "Recording does not say yet who it leaves out", "event", "recording.left_out_unnoted",
				"recording_id", utilities.IDFromBytes(source.RecordingID.Bytes).String(), "error", err.Error())
		}
	}()
}

func whoToNoteAsLeftOut(source sqlc.GetRecordingCapturePlanSourceRow) []string {
	var folded foldedCapturePlanState
	if json.Unmarshal(source.EpisodeFoldedState, &folded) != nil {
		return nil // building the plan from the same source reports this
	}
	class, err := readCapturePlanClass(source, folded.Participants)
	if err != nil {
		return nil
	}
	recorded, _ := class.recorded(recordingpipeline.MaximumEpisodeParticipants)
	var leftOut []string
	for _, entry := range class.entries {
		hasPlace := slices.ContainsFunc(recorded, func(participant captureplan.ParticipantSnapshot) bool { return participant.ID == entry.ID })
		if !hasPlace && entry.hasMedia && !entry.noted && !entry.replaced() && !entry.gone {
			leftOut = append(leftOut, entry.ID.String())
		}
	}
	return leftOut
}
