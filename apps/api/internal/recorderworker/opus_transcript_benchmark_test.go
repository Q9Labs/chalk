package recorderworker

import (
	"runtime"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

func BenchmarkOpusTranscriptClass(b *testing.B) {
	corpus, inputPayloadBytes := benchmarkOpusTranscriptCorpus()
	b.ResetTimer()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	var outputBytes int
	var batchCount int
	for iteration := 0; iteration < b.N; iteration++ {
		for _, speaker := range corpus {
			batches, err := chunkOpusTranscript(speaker)
			if err != nil {
				b.Fatal(err)
			}
			batchCount += len(batches)
			for _, batch := range batches {
				outputBytes += len(batch.Audio)
			}
		}
	}
	runtime.ReadMemStats(&after)
	b.ReportAllocs()

	const packetCount = 540_000
	const totalSeconds = 3 * 60 * 60
	const speechSeconds = totalSeconds * 3 / 5
	const wavBytesPerSecond = 16_000 * 2
	// Repository fixture ratios: mai-speech.flac is 22,215 bytes for 5 seconds
	// and the equivalent 16 kHz mono WAV body is 160,000 bytes.
	const flacToWAVSpeechRatio = 22_215.0 / 160_000.0
	iterations := float64(b.N)
	batchCountPerOp := float64(batchCount) / iterations
	outputBytesPerOp := float64(outputBytes) / iterations
	wavBytes := float64(speechSeconds*wavBytesPerSecond) + 44*batchCountPerOp
	flacEstimateBytes := float64(speechSeconds*wavBytesPerSecond) * flacToWAVSpeechRatio
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/iterations/1e6, "cpu_ms/op")
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/iterations/packetCount, "ns/packet")
	b.ReportMetric(float64(after.TotalAlloc-before.TotalAlloc)/iterations/packetCount, "bytes/packet")
	b.ReportMetric(float64(after.Mallocs-before.Mallocs)/iterations/packetCount, "allocs/packet")
	b.ReportMetric(opusTranscriptPeakRSSMiB(), "peak-rss_mib")
	b.ReportMetric(float64(inputPayloadBytes), "input_opus_payload_bytes")
	b.ReportMetric(outputBytesPerOp, "ogg_bytes")
	b.ReportMetric(flacEstimateBytes, "flac_est_bytes")
	b.ReportMetric(wavBytes, "wav_bytes")
	b.ReportMetric(wavBytes/outputBytesPerOp, "wav/ogg_x")
	b.ReportMetric(flacEstimateBytes/outputBytesPerOp, "flac/ogg_x")
	b.ReportMetric(batchCountPerOp, "batches")
}

func benchmarkOpusTranscriptCorpus() ([][]OpusTranscriptPacket, int) {
	corpus := make([][]OpusTranscriptPacket, 3)
	inputPayloadBytes := 0
	for speaker := range corpus {
		packets := make([]OpusTranscriptPacket, 0, 180_000)
		for index := 0; index < 180_000; index++ {
			at := int64(index * 20)
			cycle := (index + speaker*17) % 1_000
			speech := cycle < 600
			payload := opusTranscriptSilenceFrame
			level := uint8(110)
			if speech {
				payload = opusTranscriptSpeechFrame
				level = 30
			}
			inputPayloadBytes += len(payload)
			packets = append(packets, OpusTranscriptPacket{
				RTP:        recordingbundle.RTPPacket{SequenceNumber: uint16(index + 1), ExtendedSequenceNumber: uint64(index + 1), Timestamp: uint32(index * 960), SSRC: uint32(100 + speaker), PayloadType: 111, Payload: payload},
				AudioLevel: level, HasAudioLevel: true, RecordingRelativeMilliseconds: at,
			})
		}
		corpus[speaker] = packets
	}
	return corpus, inputPayloadBytes
}

func BenchmarkOpusTranscriptStreamClass(b *testing.B) {
	corpus, inputPayloadBytes := benchmarkOpusTranscriptCorpus()
	b.ResetTimer()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	var outputBytes int
	var batchCount int
	for iteration := 0; iteration < b.N; iteration++ {
		for _, speaker := range corpus {
			streamer := NewOpusTranscriptStreamer(func(batch OpusTranscriptBatch) error {
				batchCount++
				outputBytes += len(batch.Audio)
				return nil
			}, false)
			for _, packet := range speaker {
				if err := streamer.AddPacket(packet); err != nil {
					b.Fatal(err)
				}
			}
			if _, err := streamer.Close(); err != nil {
				b.Fatal(err)
			}
		}
	}
	runtime.ReadMemStats(&after)
	b.ReportAllocs()
	const packetCount = 540_000
	if batchCount == 0 {
		b.Fatal("no batches")
	}
	b.ReportMetric(float64(b.Elapsed().Milliseconds())/float64(b.N), "cpu_ms/op")
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/packetCount, "ns/packet")
	b.ReportMetric(float64(after.TotalAlloc-before.TotalAlloc)/float64(b.N)/packetCount, "bytes/packet")
	b.ReportMetric(float64(after.Mallocs-before.Mallocs)/float64(b.N)/packetCount, "allocs/packet")
	b.ReportMetric(opusTranscriptPeakRSSMiB(), "peak-rss_mib")
	b.ReportMetric(float64(batchCount)/float64(b.N), "batches")
	b.ReportMetric(float64(outputBytes)/float64(b.N), "ogg_bytes")
	b.ReportMetric(float64(inputPayloadBytes), "input_opus_payload_bytes")
}

// BenchmarkOpusTranscriptStreamingConstantMemory generates the same class on
// the fly instead of retaining the input class. It is the production-shaped
// measurement: a stored bundle can stream packets through the builder while
// only one bounded speech batch is live.
func BenchmarkOpusTranscriptStreamingConstantMemory(b *testing.B) {
	b.ResetTimer()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	var outputBytes, batchCount int
	for iteration := 0; iteration < b.N; iteration++ {
		for speaker := 0; speaker < 3; speaker++ {
			streamer := NewOpusTranscriptStreamer(func(batch OpusTranscriptBatch) error {
				batchCount++
				outputBytes += len(batch.Audio)
				return nil
			}, false)
			for index := 0; index < 180_000; index++ {
				cycle := (index + speaker*17) % 1_000
				payload := opusTranscriptSilenceFrame
				level := uint8(110)
				if cycle < 600 {
					payload = opusTranscriptSpeechFrame
					level = 30
				}
				at := int64(index * 20)
				if err := streamer.AddPacket(OpusTranscriptPacket{
					RTP:        recordingbundle.RTPPacket{SequenceNumber: uint16(index + 1), ExtendedSequenceNumber: uint64(index + 1), Timestamp: uint32(index * 960), SSRC: uint32(100 + speaker), PayloadType: 111, Payload: payload},
					AudioLevel: level, HasAudioLevel: true, RecordingRelativeMilliseconds: at,
				}); err != nil {
					b.Fatal(err)
				}
			}
			if _, err := streamer.Close(); err != nil {
				b.Fatal(err)
			}
		}
	}
	runtime.ReadMemStats(&after)
	b.ReportAllocs()
	const packetCount = 540_000
	iterations := float64(b.N)
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/iterations/1e6, "cpu_ms/op")
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/iterations/packetCount, "ns/packet")
	b.ReportMetric(float64(after.TotalAlloc-before.TotalAlloc)/iterations/packetCount, "bytes/packet")
	b.ReportMetric(float64(after.Mallocs-before.Mallocs)/iterations/packetCount, "allocs/packet")
	b.ReportMetric(opusTranscriptPeakRSSMiB(), "peak-rss_mib")
	b.ReportMetric(float64(batchCount)/iterations, "batches")
	b.ReportMetric(float64(outputBytes)/iterations, "ogg_bytes")
}
