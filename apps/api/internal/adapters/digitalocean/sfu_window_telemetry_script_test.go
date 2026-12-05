package digitalocean

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The stubs stand in for the node: runuser runs the command it is given, podman keeps each secret it is
// handed and refuses anything but a pipe from the node user's home, and systemctl records what it is asked.
var windowNodeStubs = map[string]string{
	"id": "#!/bin/bash\necho 1000\n",
	"runuser": `#!/bin/bash
while [[ $# -gt 0 && $1 != -- ]]; do shift; done
shift
[[ ${1:-} == env ]] && shift
[[ ${1:-} == -i ]] && shift
while [[ ${1:-} == *=* ]]; do shift; done
exec "$@"
`,
	"podman": `#!/bin/bash
echo "podman $*" >>"$STUB_LOG"
if [[ $1 == secret && $2 == create ]]; then
  [[ -p /dev/stdin ]] || { echo "podman: stdin is not a pipe" >&2; exit 125; }
  [[ $PWD == "$CHALK_WINDOW_ROOT/home/chalk-sfu" ]] || { echo "podman: cannot enter $PWD" >&2; exit 125; }
  cat >"$STUB_SECRETS/$3"
fi
`,
	"systemctl": "#!/bin/bash\necho \"systemctl $*\" >>\"$STUB_LOG\"\n",
}

type windowNode struct {
	root, secrets, log, output string
	failed                     bool
}

func (n windowNode) file(t *testing.T, path string) string {
	t.Helper()
	text, err := os.ReadFile(filepath.Join(n.root, path))
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

// windowTemplates renders the two templates a window snapshot carries, with the snapshot builder itself.
func windowTemplates(t *testing.T, out string) {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for !fileExists(filepath.Join(dir, "infrastructure/sfu/window-image")) {
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Skip("no repository checkout around the test")
		}
		dir = parent
	}
	command := exec.Command("bash", filepath.Join(dir, "infrastructure/sfu/window-image"), "templates", out, "production", strings.Repeat("ab", 20), "sha256:test")
	command.Env = append(os.Environ(), "HOME="+t.TempDir())
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("window-image templates: %v\n%s", err, output)
	}
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// runOnWindowNode runs the first-boot script against a copy of a fresh window node's files, with the user data
// that the controller would send for this telemetry written where cloud-init writes it.
func runOnWindowNode(t *testing.T, telemetry SFUWindowTelemetry, edit func(config string)) windowNode {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("the first-boot script runs only on a Linux window node")
	}
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("no bash")
	}
	node := windowNode{root: t.TempDir(), secrets: t.TempDir(), log: filepath.Join(t.TempDir(), "calls")}
	config := filepath.Join(node.root, "etc/chalk-sfu")
	stubs := filepath.Join(t.TempDir(), "bin")
	userData := filepath.Join(node.root, "run/chalk-window-telemetry")
	for _, path := range []string{config, stubs, userData, filepath.Join(node.root, "home/chalk-sfu")} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	windowTemplates(t, config)
	if edit != nil {
		edit(config)
	}
	for name, body := range windowNodeStubs {
		if err := os.WriteFile(filepath.Join(stubs, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, content := range map[string]string{"endpoint": telemetry.Endpoint, "metrics-headers": telemetry.MetricsHeaders, "log-headers": telemetry.LogsHeaders} {
		if content != "" {
			if err := os.WriteFile(filepath.Join(userData, name), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	command := exec.Command("bash", "-c", sfuWindowTelemetryScript)
	command.Env = []string{"PATH=" + stubs + ":/usr/bin:/bin", "CHALK_WINDOW_ROOT=" + node.root, "STUB_LOG=" + node.log, "STUB_SECRETS=" + node.secrets}
	output, err := command.CombinedOutput()
	node.output, node.failed = string(output), err != nil
	if fileExists(userData) {
		t.Error("the user data copy outlived the script")
	}
	for _, secret := range []string{telemetry.MetricsHeaders, telemetry.LogsHeaders} {
		if secret != "" && strings.Contains(node.output, secret) {
			t.Error("the script printed a header value")
		}
	}
	return node
}

// The first-boot script ran on no real template before it reached production. Run against the templates a
// snapshot carries, it must leave the node's unit with both secrets and its settings with the endpoint.
func TestTheFirstBootScriptTurnsExportOnForTheSnapshotsTemplates(t *testing.T) {
	telemetry := windowTelemetry()
	node := runOnWindowNode(t, telemetry, nil)
	if node.failed {
		t.Fatalf("script failed: %s", node.output)
	}
	unit := node.file(t, "etc/chalk-sfu/chalk-sfu.container.template")
	for _, want := range []string{"Secret=chalk-sfu-otlp-headers,type=env,target=OTEL_EXPORTER_OTLP_METRICS_HEADERS\n", "Secret=chalk-sfu-otlp-log-headers,type=env,target=OTEL_EXPORTER_OTLP_LOGS_HEADERS\n"} {
		if !strings.Contains(unit, want) {
			t.Errorf("unit lacks %q:\n%s", want, unit)
		}
	}
	if strings.Contains(unit, "export is off") {
		t.Errorf("unit still says export is off:\n%s", unit)
	}
	if settings := node.file(t, "etc/chalk-sfu/sfu.env.template"); !strings.Contains(settings, "\nSFU_OTLP_ENDPOINT="+telemetry.Endpoint+"\n") {
		t.Errorf("settings lack the endpoint:\n%s", settings)
	}
	for secret, want := range map[string]string{"chalk-sfu-otlp-headers": telemetry.MetricsHeaders, "chalk-sfu-otlp-log-headers": telemetry.LogsHeaders} {
		if got, err := os.ReadFile(filepath.Join(node.secrets, secret)); err != nil || string(got) != want {
			t.Errorf("podman secret %s = %q, %v", secret, got, err)
		}
	}
	if calls, _ := os.ReadFile(node.log); !strings.HasSuffix(string(calls), "systemctl restart chalk-sfu-window.service\n") {
		t.Errorf("the boot unit was not run again last:\n%s", calls)
	}
	if !strings.Contains(node.output, "export installed for metrics log") {
		t.Errorf("output = %q", node.output)
	}
}

func TestTheFirstBootScriptInstallsOnlyTheHeadersItIsGiven(t *testing.T) {
	telemetry := windowTelemetry()
	telemetry.MetricsHeaders = ""
	node := runOnWindowNode(t, telemetry, nil)
	if node.failed {
		t.Fatalf("script failed: %s", node.output)
	}
	unit := node.file(t, "etc/chalk-sfu/chalk-sfu.container.template")
	if !strings.Contains(unit, "Secret=chalk-sfu-otlp-log-headers,") || strings.Contains(unit, "Secret=chalk-sfu-otlp-headers,") || !strings.Contains(unit, "# Metrics export is off:") {
		t.Errorf("unit:\n%s", unit)
	}
}

// A snapshot whose templates do not take an edit used to start the node without export and say nothing.
func TestTheFirstBootScriptStopsAndSaysWhyWhenATemplateDoesNotTakeTheEdit(t *testing.T) {
	for name, edit := range map[string]func(config string){
		"unit": func(config string) {
			replaceInFile(t, filepath.Join(config, "chalk-sfu.container.template"), "# Log export is off:", "# Logs are not exported:")
		},
		"settings": func(config string) {
			replaceInFile(t, filepath.Join(config, "sfu.env.template"), "SFU_OTLP_ENDPOINT=", "SFU_OTLP_URL=")
		},
	} {
		t.Run(name, func(t *testing.T) {
			node := runOnWindowNode(t, windowTelemetry(), edit)
			if !node.failed || !strings.Contains(node.output, "chalk-window-telemetry: the "+name) || !strings.Contains(node.output, "the node runs without export") {
				t.Fatalf("failed=%v output=%q", node.failed, node.output)
			}
			if calls, _ := os.ReadFile(node.log); strings.Contains(string(calls), "restart chalk-sfu-window.service") {
				t.Error("the node was restarted after a failed edit")
			}
		})
	}
}

func replaceInFile(t *testing.T, path, old, new string) {
	t.Helper()
	text, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(text), old) {
		t.Fatalf("%s lacks %q: %v", path, old, err)
	}
	if err := os.WriteFile(path, []byte(strings.Replace(string(text), old, new, 1)), 0o600); err != nil {
		t.Fatal(err)
	}
}
