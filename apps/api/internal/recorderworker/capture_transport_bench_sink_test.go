package recorderworker

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

type captureBenchSink struct {
	targetMs    int64
	timeScale   int64
	client      *http.Client
	uploadURL   string
	key         []byte
	started     time.Time
	mu          sync.Mutex
	assemblers  [captureBenchClasses]*recordingbundle.Assembler
	uploads     atomic.Uint64
	uploadBytes atomic.Uint64
}

func newCaptureBenchSink(targetMs, timeScale int64, client *http.Client, uploadURL string, started time.Time) *captureBenchSink {
	return &captureBenchSink{targetMs: targetMs, timeScale: timeScale, client: client, uploadURL: uploadURL, key: bytes.Repeat([]byte{9}, 32), started: started}
}
func (s *captureBenchSink) mono() int64 { return time.Since(s.started).Milliseconds() * s.timeScale }
func (s *captureBenchSink) newAssembler(class int) (*recordingbundle.Assembler, error) {
	recording := fmt.Sprintf("recording-class-%d", class)
	encryption := recordingbundle.EncryptionContext{Environment: "bench", TenantID: "tenant", EpisodeID: fmt.Sprintf("episode-%d", class), RecordingID: recording, JobID: "job", BundleSchema: recordingbundle.Version, KeyHandle: "key"}
	return recordingbundle.NewAssembler(recordingbundle.AssemblerConfig{RecordingID: recording, CaptureEpoch: 1, Sequence: 1, RecorderEnvelopeDigest: strings.Repeat("a", 64), Encryption: encryption, AllocationVersion: 1, TargetDurationMilliseconds: s.targetMs})
}
func (s *captureBenchSink) Add(spec captureBenchTrack, packet *rtp.Packet) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	assembler := s.assemblers[spec.Class]
	if assembler == nil {
		var err error
		assembler, err = s.newAssembler(spec.Class)
		if err != nil {
			return err
		}
		s.assemblers[spec.Class] = assembler
	}
	identity := recordingbundle.TrackIdentity{TrackID: spec.Track, Epoch: 1, MID: spec.MID, Codec: spec.Codec, Layer: "high"}
	mono := s.mono()
	input := recordingbundle.MediaPacket{Track: identity, Packet: recordingbundle.RTPPacket{SequenceNumber: packet.SequenceNumber, ExtendedSequenceNumber: uint64(packet.SequenceNumber), Timestamp: packet.Timestamp, SSRC: packet.SSRC, PayloadType: packet.PayloadType, Marker: packet.Marker, Payload: packet.Payload}, MonotonicMilliseconds: mono, MediaMilliseconds: mono}
	for attempt := 0; attempt < 2; attempt++ {
		err := assembler.AddPacket(input)
		if err == nil {
			return nil
		}
		if !errors.Is(err, recordingbundle.ErrAssemblerClosed) && !errors.Is(err, recordingbundle.ErrDurationLimit) {
			return err
		}
		if err := s.persistLocked(spec.Class); err != nil {
			return err
		}
		assembler, err = s.newAssembler(spec.Class)
		if err != nil {
			return err
		}
		s.assemblers[spec.Class] = assembler
	}
	return recordingbundle.ErrAssemblerClosed
}
func (s *captureBenchSink) persistLocked(class int) error {
	assembler := s.assemblers[class]
	if assembler == nil {
		return nil
	}
	sealed, err := assembler.Seal()
	if err != nil {
		return err
	}
	encoded, err := recordingbundle.EncryptSealed(s.key, sealed)
	if err != nil {
		return err
	}
	response, err := s.client.Post(s.uploadURL, "application/octet-stream", bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	if copyErr != nil {
		return copyErr
	}
	if response.StatusCode >= 300 {
		return fmt.Errorf("mock upload status %d", response.StatusCode)
	}
	s.uploads.Add(1)
	s.uploadBytes.Add(uint64(len(encoded)))
	recordingbundle.ClearSealedBundle(&sealed)
	return nil
}
func (s *captureBenchSink) Finish() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	mono := s.mono()
	for class, assembler := range s.assemblers {
		if assembler == nil {
			continue
		}
		if !assembler.Closed() {
			if err := assembler.Close(recordingbundle.CloseReasonFinalStop, mono, mono); err != nil {
				return err
			}
		}
		if err := s.persistLocked(class); err != nil {
			return err
		}
	}
	return nil
}
func captureBenchHTTPClient() (*http.Client, error) {
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(os.Getenv("CAPTURE_BENCH_CA"))) {
		return nil, errors.New("benchmark CA PEM did not parse")
	}
	return &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS13, RootCAs: pool}, MaxIdleConns: 4, MaxIdleConnsPerHost: 4}, Timeout: 5 * time.Second}, nil
}
