package captionworker_test

import (
	"context"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captionworker"
	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
)

func nextUpdate(t *testing.T, updates <-chan livecaptions.Update) livecaptions.Update {
	t.Helper()
	select {
	case update := <-updates:
		return update
	case <-time.After(10 * time.Second):
		t.Fatal("the worker reported nothing")
		return livecaptions.Update{}
	}
}

func TestQuietSpeakerIsHeardAndTranslated(t *testing.T) {
	t.Parallel()
	tapPath, _ := speakIntoTap(t, 0.006, time.Second)
	loudest := make(chan float64, 1)
	soniox := serveSoniox(t, func(stream sonioxStream) {
		if stream.key != "Bearer test-key" {
			t.Errorf("Soniox got credential %q", stream.key)
		}
		if translation, _ := stream.start["translation"].(map[string]any); translation["target_language"] != "ur" {
			t.Errorf("Soniox was asked for %v, want Urdu", stream.start)
		}
		peak := 0.0
		for chunk := 0; ; chunk++ {
			loudness, open := stream.hear(t)
			if !open {
				break
			}
			peak = max(peak, loudness)
			if chunk == 5 {
				stream.reply(t, `{"tokens":[{"text":"Good ","is_final":true,"translation_status":"original"},{"text":"mor","is_final":false,"translation_status":"original"}]}`)
			}
		}
		loudest <- peak
		stream.reply(t, `{"tokens":[{"text":"morning","is_final":true,"translation_status":"original"},{"text":"صبح بخیر","is_final":true,"translation_status":"translation"},{"text":"<end>","is_final":true}]}`)
		stream.reply(t, `{"tokens":[],"finished":true}`)
	})
	speakerID, updates := startWorker(t, tapPath, soniox, livecaptions.Original, livecaptions.Urdu)

	growing := nextUpdate(t, updates)
	if len(growing.Lines) != 1 || growing.Lines[0].Text != "Good mor" || growing.Lines[0].Final || growing.Lines[0].ParticipantID != speakerID {
		t.Fatalf("first caption = %+v, want the unfinished original words of the speaker", growing.Lines)
	}
	// Nobody has spoken for five seconds by the time the stream ends, so the last words close it.
	done := nextUpdate(t, updates)
	want := []livecaptions.Line{
		{ID: growing.Lines[0].ID, ParticipantID: speakerID, Language: livecaptions.Original, Text: "Good morning", Final: true},
		{ID: growing.Lines[0].ID, ParticipantID: speakerID, Language: livecaptions.Urdu, Text: "صبح بخیر", Final: true},
	}
	if !slices.Equal(done.Lines, want) {
		t.Errorf("last caption = %+v, want %+v", done.Lines, want)
	}
	if peak := <-loudest; peak < 0.07 || peak > 0.15 {
		t.Errorf("speech at 0.006 reached Soniox at %.3f, want about 0.1", peak)
	}
}

func TestSilentMicrophoneCostsNothing(t *testing.T) {
	t.Parallel()
	tapPath, delivered := speakIntoTap(t, 0, 0)
	soniox := serveSoniox(t, func(sonioxStream) { t.Error("a silent microphone opened a paid stream") })
	startWorker(t, tapPath, soniox, livecaptions.Original)
	for delivered() < 100 {
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSonioxWithoutCreditLeavesTheTapAlone(t *testing.T) {
	t.Parallel()
	tapPath, delivered := speakIntoTap(t, 0.1, time.Hour)
	var asked atomic.Int32
	soniox := serveSoniox(t, func(stream sonioxStream) {
		asked.Add(1)
		stream.reply(t, `{"tokens":[],"error_code":402,"error_type":"organization_balance_exhausted","error_message":"Organization balance exhausted."}`)
	})
	_, updates := startWorker(t, tapPath, soniox, livecaptions.Urdu)
	if update := nextUpdate(t, updates); !update.Unavailable || len(update.Lines) != 0 {
		t.Fatalf("after a refusal viewers were told %+v, want unavailable", update)
	}
	refusedAt := delivered()
	for delivered() < refusedAt+100 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := asked.Load(); got != 1 {
		t.Errorf("a provider that refused was asked %d times in two seconds of speech, want once", got)
	}
}

func TestSonioxReportsWhyItRefused(t *testing.T) {
	t.Parallel()
	soniox := serveSoniox(t, func(stream sonioxStream) {
		stream.reply(t, `{"tokens":[],"error_code":402,"error_type":"organization_balance_exhausted","error_message":"Organization balance exhausted."}`)
	})
	err := soniox.Transcribe(t.Context(), livecaptions.Original, make(chan []byte), func(captionworker.Phrase) { t.Error("heard a phrase from a refusal") })
	if err == nil || !strings.Contains(err.Error(), "402 organization_balance_exhausted") {
		t.Errorf("refusal error = %v, want the reason", err)
	}
	unreachable := captionworker.Soniox{URL: "ws://127.0.0.1:1", Key: "test-key"}
	if err := unreachable.Transcribe(context.Background(), livecaptions.Original, nil, nil); err == nil {
		t.Error("an unreachable provider gave no error")
	}
}

func TestSpeechAlreadyInTheTargetLanguageIsItsOwnTranslation(t *testing.T) {
	t.Parallel()
	soniox := serveSoniox(t, func(stream sonioxStream) {
		stream.reply(t, `{"tokens":[{"text":"السلام ","is_final":true,"translation_status":"none"},{"text":"open the book","is_final":true,"translation_status":"original"},{"text":"کتاب کھولیں","is_final":true,"translation_status":"translation"},{"text":"<end>","is_final":true},{"text":"next","is_final":false,"translation_status":"original"}]}`)
		stream.reply(t, `{"tokens":[{"text":"next","is_final":true,"translation_status":"original"}],"finished":true}`)
	})
	var heard []captionworker.Phrase
	if err := soniox.Transcribe(t.Context(), livecaptions.Urdu, make(chan []byte), func(phrase captionworker.Phrase) { heard = append(heard, phrase) }); err != nil {
		t.Fatal(err)
	}
	want := []captionworker.Phrase{
		{Original: "السلام open the book", Translated: "السلام کتاب کھولیں", Final: true},
		{Original: "next"},
		{Original: "next"},
		{Original: "next", Final: true},
	}
	if !slices.Equal(heard, want) {
		t.Errorf("heard %+v, want %+v", heard, want)
	}
}
