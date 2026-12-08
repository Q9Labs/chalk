package observability

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

func TestKernelConfigNamesTheAPIAndItsRelease(t *testing.T) {
	for version, want := range map[string]string{
		"managed-episode-20261205T144747Z-1030545b-6c015d28": "1030545b",
		"3494ac6e59": "3494ac6e59",
		"dev":        "",
	} {
		config := KernelConfig("production", version)
		if config.Module != "api" || config.Env != "production" || config.Platform != "server" || config.ReleaseSHA != want {
			t.Fatalf("KernelConfig(production, %q) = %+v, want module api, env production, platform server, release %q", version, config, want)
		}
	}
}

func TestKernelConfigPutsTheEnvelopeOnEveryRecord(t *testing.T) {
	var out bytes.Buffer
	config := KernelConfig("production", "managed-episode-20261205T144747Z-1030545b-6c015d28")
	config.Logger = slog.New(slog.NewJSONHandler(&out, nil))
	obs.Configure(config)
	t.Cleanup(func() { obs.Configure(obs.Config{}) })
	obs.Fact(context.Background(), "recording.capture_empty",
		obs.F(obs.FieldTenantID, "t"), obs.F(obs.FieldEpisodeID, "e"), obs.F(obs.FieldRecordingID, "r"), obs.F(obs.FieldJobID, "j"),
		obs.F(obs.FieldMediaBundleCount, 0), obs.F(obs.FieldGapBundleCount, 0))
	var record map[string]any
	if err := json.Unmarshal(out.Bytes(), &record); err != nil {
		t.Fatalf("record: %v (%s)", err, out.String())
	}
	if record[obs.FieldModule] != "api" || record[obs.FieldEnv] != "production" || record[obs.FieldReleaseSHA] != "1030545b" {
		t.Fatalf("record envelope = module %v env %v release %v", record[obs.FieldModule], record[obs.FieldEnv], record[obs.FieldReleaseSHA])
	}
}
