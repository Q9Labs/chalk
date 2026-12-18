package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

func TestKernelConfigPutsTheEnvelopeOnEveryRecord(t *testing.T) {
	t.Cleanup(func() { obs.Configure(obs.Config{}) })
	for version, want := range map[string]string{
		"managed-episode-20261205T144747Z-1030545b-6c015d28": "1030545b",
		"3494ac6e59": "3494ac6e59",
		"dev":        "",
	} {
		var out bytes.Buffer
		config := kernelConfig("production", version)
		config.Logger = slog.New(slog.NewJSONHandler(&out, nil))
		obs.Configure(config)
		obs.Fact(context.Background(), "recording.capture_empty",
			obs.F(obs.FieldTenantID, "t"), obs.F(obs.FieldEpisodeID, "e"), obs.F(obs.FieldRecordingID, "r"), obs.F(obs.FieldJobID, "j"),
			obs.F(obs.FieldMediaBundleCount, 0), obs.F(obs.FieldGapBundleCount, 0))
		var record map[string]any
		if err := json.Unmarshal(out.Bytes(), &record); err != nil {
			t.Fatalf("record: %v (%s)", err, out.String())
		}
		release, _ := record[obs.FieldReleaseSHA].(string)
		if record[obs.FieldModule] != "api" || record[obs.FieldEnv] != "production" || record[obs.FieldPlatform] != "server" || release != want {
			t.Fatalf("version %q: record = %v, want module api, env production, platform server, release %q", version, record, want)
		}
	}
}
