package digitalocean

import (
	"encoding/base64"
	"fmt"
	"strings"
)

// SFUWindowCaptureDirectory is where a window node's user data puts its capture worker's certificate and key, and
// where infrastructure/sfu/window-boot reads them.
const SFUWindowCaptureDirectory = "/run/chalk-window-capture"

// sfuWindowFile is one file the Droplet's user data writes under /run, which a reboot empties.
type sfuWindowFile struct{ path, mode, content string }

// captureFiles issues the capture worker identity of the node called name, none when the nodes run no worker.
func (a *SFUWindow) captureFiles(name string) ([]sfuWindowFile, error) {
	if a.capture == nil {
		return nil, nil
	}
	certificate, key, err := a.capture(name)
	if err != nil {
		return nil, fmt.Errorf("issue the window node's capture worker identity: %w", err)
	}
	return []sfuWindowFile{{SFUWindowCaptureDirectory + "/worker.crt", "0600", string(certificate)}, {SFUWindowCaptureDirectory + "/worker.key", "0600", string(key)}}, nil
}

// sfuWindowUserData renders the cloud-config that writes the telemetry's and the capture worker's files, and runs
// the telemetry install, or "" when there is neither. window-boot installs the capture worker's files itself.
func sfuWindowUserData(telemetry SFUWindowTelemetry, capture []sfuWindowFile) string {
	files := append(telemetry.files(), capture...)
	if len(files) == 0 {
		return ""
	}
	var out strings.Builder
	out.WriteString("#cloud-config\nwrite_files:\n")
	for _, file := range files {
		fmt.Fprintf(&out, "  - path: %s\n    permissions: '%s'\n    encoding: b64\n    content: %s\n", file.path, file.mode, base64.StdEncoding.EncodeToString([]byte(file.content)))
	}
	if telemetry.enabled() {
		out.WriteString("runcmd:\n  - [/bin/bash, /run/chalk-window-telemetry/install]\n")
	}
	return out.String()
}
