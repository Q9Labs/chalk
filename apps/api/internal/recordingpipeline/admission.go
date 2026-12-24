package recordingpipeline

// Far above the classes that want a recording at once, 23 at the peak in December 2026: a class that finds every
// recorder busy waits its turn, and only this limit refuses it. The fleet's own MAX_NODES bounds the machines.
// The checks on recording_capacity hold the same two numbers.
const (
	MaximumEpisodes     = 60
	MaximumParticipants = 600
)

// AdmissionLimits bounds the fleet's concurrent reservations, not each Recording.
type AdmissionLimits struct {
	RecordingCap   int
	ParticipantCap int
}

func (l AdmissionLimits) WithDefaults() AdmissionLimits {
	if l.RecordingCap == 0 {
		l.RecordingCap = MaximumEpisodes
	}
	if l.ParticipantCap == 0 {
		l.ParticipantCap = MaximumParticipants
	}
	return l
}

func (l AdmissionLimits) BitrateCapBPS() int64 {
	return int64(l.WithDefaults().RecordingCap) * MaximumInputBitrateBPS
}
