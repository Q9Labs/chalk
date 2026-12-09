package worker

import (
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

const credentialProbeEnv = "RENDERER_TEST_CREDENTIAL_PROBE"

// TestMain lets the credential test start this test binary as a stand-in renderer: it drops the credentials
// the way the real runtime does, then prints the environment its own /proc entry shows to other processes.
func TestMain(m *testing.M) {
	if os.Getenv(credentialProbeEnv) == "1" {
		if err := DropLambdaCredentials(); err != nil {
			os.Stderr.WriteString(err.Error())
			os.Exit(2)
		}
		environ, err := os.ReadFile("/proc/self/environ")
		if err != nil {
			os.Stderr.WriteString(err.Error())
			os.Exit(3)
		}
		os.Stdout.Write(environ)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestDroppedCredentialsLeaveTheProcEnvironment(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc/<pid>/environ is Linux only")
	}
	command := exec.Command(os.Args[0], "-test.run=^$")
	command.Env = []string{
		credentialProbeEnv + "=1",
		"AWS_ACCESS_KEY_ID=AKIAPROBE",
		"AWS_SECRET_ACCESS_KEY=secret-probe",
		"AWS_SESSION_TOKEN=token-probe",
		"AWS_LAMBDA_RUNTIME_API=127.0.0.1:9001",
		"CONTROL_API_BASE_URL=https://control.example",
	}
	// The test binary links PDFium, so the probe cannot even load without the library path.
	if libraryPath := os.Getenv("LD_LIBRARY_PATH"); libraryPath != "" {
		command.Env = append(command.Env, "LD_LIBRARY_PATH="+libraryPath)
	}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("probe failed: %v", err)
	}
	environ := string(output)
	for _, leaked := range []string{"AKIAPROBE", "secret-probe", "token-probe"} {
		if strings.Contains(environ, leaked) {
			t.Fatalf("/proc/self/environ still holds %q after the restart", leaked)
		}
	}
	for _, kept := range []string{"AWS_LAMBDA_RUNTIME_API=127.0.0.1:9001", "CONTROL_API_BASE_URL=https://control.example"} {
		if !strings.Contains(environ, kept) {
			t.Fatalf("/proc/self/environ lost %q: %q", kept, environ)
		}
	}
}

func TestWithoutLambdaCredentialsKeepsEverythingElse(t *testing.T) {
	kept, dropped := withoutLambdaCredentials([]string{"AWS_REGION=us-east-1", "AWS_SESSION_TOKEN=x", "PATH=/bin"})
	if !dropped || strings.Join(kept, ",") != "AWS_REGION=us-east-1,PATH=/bin" {
		t.Fatalf("kept %v dropped %v", kept, dropped)
	}
	if _, dropped := withoutLambdaCredentials([]string{"PATH=/bin"}); dropped {
		t.Fatal("an environment without credentials was restarted")
	}
}
