package recordingpipeline

// claimableKind reports whether the claimant may lease jobs of the kind it
// asks for. Only the API prepares transcription, so no managed worker can.
func claimableKind(input ClaimInput) bool {
	switch input.Kind {
	case JobKindCapture, JobKindRender:
		return true
	case JobKindTranscription:
		return !input.ManagedWorker
	}
	return false
}
