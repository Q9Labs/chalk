package postgres

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
)

func TestRecordingCompletionLeavesHiddenChatOut(t *testing.T) {
	origin := time.Now()
	empty := []byte("[]")
	first, second := `[{"message_id":"a","sequence":1}]`, `[{"message_id":"b","sequence":2}]`
	for setting, want := range map[tenants.RecordingChat]int{tenants.RecordingChatShown: 1, tenants.RecordingChatHidden: 0} {
		source, err := mapRecordingPresentationCompletionSource(sqlc.GetRecordingPresentationCompletionSourceRow{
			RecordingChat:        string(setting),
			SchemaVersion:        recordingpresentation.SchemaVersion,
			Profile:              []byte("{}"),
			CaptureReadyAt:       pgtype.Timestamptz{Time: origin, Valid: true},
			EndedAt:              pgtype.Timestamptz{Time: origin.Add(time.Second), Valid: true},
			DurationMillis:       1000,
			EpisodeControlEvents: empty, EpisodeControlTailEventsJson: "[]",
			InitialChatMessages: []byte(first), ChatTailMessagesJson: second,
			WhiteboardEvents: empty, WhiteboardFilesJson: "[]",
			CapturePlansJson: "[]", ReactionsJson: "[]", ScreenAnnotationJson: "[]",
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(source.InitialChatMessages) != want || len(source.ChatTailMessages) != want {
			t.Fatalf("chat %q kept %d and %d messages, want %d each", setting, len(source.InitialChatMessages), len(source.ChatTailMessages), want)
		}
	}
}
