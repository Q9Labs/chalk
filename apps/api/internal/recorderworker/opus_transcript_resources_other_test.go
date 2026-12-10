//go:build !unix

package recorderworker

// Peak RSS is measured only on Unix; elsewhere it reports zero.
func opusTranscriptPeakRSSMiB() float64 { return 0 }
