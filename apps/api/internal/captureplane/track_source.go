package captureplane

// TrackSource identifies the publication source in Chalk vocabulary.
type TrackSource string

const (
	TrackSourceMicrophone TrackSource = "microphone"
	TrackSourceCamera     TrackSource = "camera"
	TrackSourceScreen     TrackSource = "screen"
	// TrackSourceScreenAudio is the sound of a shared tab, published beside its picture.
	TrackSourceScreenAudio TrackSource = "screen_audio"
)

// TrackKind identifies the media kind carried by a publication.
type TrackKind string

const (
	TrackKindAudio TrackKind = "audio"
	TrackKindVideo TrackKind = "video"
)

func (s TrackSource) String() string { return string(s) }

// Kind is the only media kind the source carries.
func (s TrackSource) Kind() (kind TrackKind, known bool) {
	switch s {
	case TrackSourceMicrophone, TrackSourceScreenAudio:
		return TrackKindAudio, true
	case TrackSourceCamera, TrackSourceScreen:
		return TrackKindVideo, true
	default:
		return "", false
	}
}

func (k TrackKind) String() string { return string(k) }
