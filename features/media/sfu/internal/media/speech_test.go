package media

import (
	"testing"
	"time"
)

// spoken plays seconds of packets, whose level depends on the packet's index, and returns the share
// that counted as speech in the last half.
func spoken(s *speech, from time.Duration, seconds int, level func(index int) byte) float64 {
	total, heard := seconds*50, 0
	for index := range total {
		at := int64(from + time.Duration(index+1)*20*time.Millisecond)
		if s.heard(level(index), at) && index >= total/2 {
			heard++
		}
	}
	return float64(heard) / float64(total/2)
}

// words is a voice at level with a pause at pause every 600 ms.
func words(level, pause byte) func(index int) byte {
	return func(index int) byte {
		if index%30 < 10 {
			return pause
		}
		return level + byte(index%5)
	}
}

func steady(level byte) func(int) byte { return func(int) byte { return level } }

func TestSpeechIsTheVoiceAndNotTheRoom(t *testing.T) {
	click := func(index int) byte {
		if index%40 < 2 {
			return 52
		}
		return 75
	}
	for _, test := range []struct {
		name     string
		level    func(int) byte
		min, max float64
	}{
		{"a normal voice", words(25, 70), 0.6, 0.7},
		{"a faint voice", words(56, 75), 0.4, 0.7},
		{"a faint voice in a noisy room", words(53, 68), 0.4, 0.7},
		{"a steady fan", steady(56), 0, 0},
		{"clicks", click, 0, 0},
		{"a quiet room", words(68, 75), 0, 0},
		{"digital silence", steady(127), 0, 0},
	} {
		if share := spoken(&speech{}, 0, 30, test.level); share < test.min || share > test.max {
			t.Errorf("%s counted as speech in %.0f%% of its packets, want %.0f%% to %.0f%%", test.name, share*100, test.min*100, test.max*100)
		}
	}
}

// Someone who talks at a normal level is not heard for a murmur or a television far behind them, until
// they have been quiet for minutes.
func TestAMurmurAfterANormalVoiceIsNoSpeech(t *testing.T) {
	var s speech
	spoken(&s, 0, 10, words(25, 70))
	if share := spoken(&s, 10*time.Second, 30, words(56, 75)); share != 0 {
		t.Errorf("a murmur right after a normal voice counted as speech in %.0f%% of its packets", share*100)
	}
	if share := spoken(&s, 11*time.Minute, 30, words(56, 75)); share < 0.4 {
		t.Errorf("a faint voice minutes later counted as speech in %.0f%% of its packets, want 40%% or more", share*100)
	}
}
