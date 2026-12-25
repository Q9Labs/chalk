package tests

import (
	"strings"
	"testing"
	"time"
)

// microphoneRows are the media rows the node wrote about microphones.
func microphoneRows(svc *service) []string {
	var rows []string
	for line := range strings.SplitSeq(svc.logs.String(), "\n") {
		if strings.Contains(line, "sfu.media.ingress") && strings.Contains(line, "source=microphone") {
			rows = append(rows, line)
		}
	}
	return rows
}

// The media row says how loud the voice was on average, in power and not in dB, and leaves out what
// the microphone sent between words. A microphone that carried no voice gets no figure.
func TestTheMediaRowSaysHowLoudTheVoiceWas(t *testing.T) {
	for _, test := range []struct {
		name  string
		level func(index int) byte
		want  string
	}{
		{"voice between pauses", func(index int) byte { return [4]byte{0x80 | 30, 127, 0x80 | 40, 60}[index%4] }, " voice_dbov=-32.6"},
		{"a faint voice", func(int) byte { return 0x80 | 58 }, " voice_dbov=-58"},
		{"no voice", func(int) byte { return 60 }, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			svc := startService(t, newAuthority(t, "chalk test CA"))
			svc.grantSources(t, scopeA)
			stop := publishLevelledMicrophone(t, svc, svc.createSession(t, "create-voice", scopeA), test.level)
			time.Sleep(3 * time.Second)
			stop()
			svc.stop()
			rows := microphoneRows(svc)
			if len(rows) == 0 {
				t.Fatal("the node wrote no media row for the microphone")
			}
			last := rows[len(rows)-1]
			if test.want == "" && strings.Contains(last, "voice_dbov") || !strings.Contains(last+" ", test.want) {
				t.Errorf("the media row is %q, want %q in it", last, test.want)
			}
		})
	}
}
