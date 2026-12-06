package chalksfu

import "log/slog"

// logsExportOf names whether a node's logs reach the store: "on", "off", or "unknown" for a node
// that predates the field.
func logsExportOf(export *bool) string {
	switch {
	case export == nil:
		return "unknown"
	case *export:
		return "on"
	default:
		return "off"
	}
}

// readyLogLevel makes a node that takes Episodes with its logs in its journal a warning, because its
// Episodes then have no SFU rows and nothing else says why.
func readyLogLevel(export *bool) slog.Level {
	if export != nil && !*export {
		return slog.LevelWarn
	}
	return slog.LevelInfo
}
