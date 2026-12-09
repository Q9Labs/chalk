package main

import "github.com/q9labs/chalk/apps/api/internal/sdktelemetry"

// applyTelemetryConstraints bounds the fields of the telemetry route.
func applyTelemetryConstraints(schema map[string]any, schemaName string, fieldName string) {
	if schemaName != "TelemetryRequest" {
		return
	}
	switch fieldName {
	case "version":
		schema["enum"] = []int{sdktelemetry.Version, sdktelemetry.LedgerVersion}
	case "events":
		schema["minItems"] = 0
		schema["maxItems"] = sdktelemetry.EventLimit
		schema["description"] = "Version 1 requires 1 to 100 events. Version 2 allows 0 to 100, and an empty list only when end is set."
	case "dropped_seqs":
		schema["maxItems"] = sdktelemetry.MaxDropRanges
	case "tracks":
		schema["maxItems"] = sdktelemetry.MaxTracks
	case "mid":
		schema["pattern"] = sdktelemetry.MIDPattern
	case "sync_host":
		schema["pattern"] = sdktelemetry.HostPattern
	default:
		applyTelemetryRange(schema, fieldName)
	}
}

func applyTelemetryRange(schema map[string]any, fieldName string) {
	if low, high, numeric := sdktelemetry.FieldRange(fieldName); numeric {
		schema["minimum"] = low
		schema["maximum"] = high
	}
}

func telemetryFieldEnum(schemaName string, fieldName string) []string {
	if schemaName == "TelemetryRequest" {
		return sdktelemetry.FieldEnum(fieldName)
	}
	return nil
}
