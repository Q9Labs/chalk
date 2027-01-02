package recordingpresentation

import (
	"reflect"
	"testing"
	"time"
)

func TestPresentedFilesOnCaptureClock(t *testing.T) {
	origin := time.UnixMilli(1_000_000)
	at := func(ms int64, document string, page int32, startedMS int64) PresentedFileFact {
		return PresentedFileFact{AtMS: ms, DocumentID: document, Page: page, StartedAtMS: startedMS, ImageKey: document}
	}
	facts := presentedFilesOnCaptureClock(CompletionSource{
		CaptureReadyAt: origin, DurationMillis: 1_000,
		PresentedFiles: []PresentedFileFact{
			at(990_000, "a", 1, 980_000), at(995_000, "a", 2, 980_000), // Both before capture: only the last was up at the start.
			at(1_000_400, "b", 1, 1_000_450), // The clock that started the file runs ahead.
			at(1_000_400, "b", 2, 1_000_450),
			at(1_001_000, "c", 1, 1_001_000), // The Recording is over.
		},
	})
	want := []PresentedFileFact{at(0, "a", 2, -20_000), at(400, "b", 2, 400)}
	if !reflect.DeepEqual(facts, want) {
		t.Fatalf("facts = %+v, want %+v", facts, want)
	}
}

func TestPresentedPagesKeepsTheFirstPagesThatFit(t *testing.T) {
	page := func(number int32) PresentedFileFact {
		return PresentedFileFact{DocumentID: "a", Page: number, ImageKey: "key"}
	}
	facts := []PresentedFileFact{page(1), page(2), page(1), {DocumentID: "a", Page: 9}, {}, page(3)}
	for room, want := range map[int]int{-1: 0, 0: 0, 2: 2, 10: 3} {
		pages, missed := presentedPages(facts, room)
		if len(pages) != want || missed != (want < 3) {
			t.Errorf("room %d keeps %d pages and missed=%t, want %d", room, len(pages), missed, want)
		}
	}
	moments := presentedMoments(facts, map[string]struct{}{page(2).assetID(): {}})
	if len(moments) != len(facts) || moments[1].Page == nil || moments[0].Page != nil || moments[4].Page != nil {
		t.Fatalf("moments = %+v, want a page only where one is stored", moments)
	}
}
