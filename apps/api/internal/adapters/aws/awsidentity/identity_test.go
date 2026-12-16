package awsidentity

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
)

var now = time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

func writeFile(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "credentials.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func credentialsJSON(expiration string) string {
	return `{"Version":1,"AccessKeyId":"ASIAEXAMPLE","SecretAccessKey":"secret-value","SessionToken":"token-value","Expiration":"` + expiration + `"}`
}

func TestRetrieveReadsCredentialProcessJSON(t *testing.T) {
	path := writeFile(t, credentialsJSON("2026-12-16T00:00:00Z"))
	credentials, err := FileProvider{Path: path, Now: func() time.Time { return now }}.Retrieve(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if credentials.AccessKeyID != "ASIAEXAMPLE" || credentials.SessionToken != "token-value" || !credentials.CanExpire || !credentials.Expires.Equal(time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("unexpected credentials: %+v", credentials)
	}
}

func TestRetrieveRejectsBadFilesWithoutEchoingThem(t *testing.T) {
	cases := map[string]string{
		"expired":        credentialsJSON("2026-12-15T11:59:59Z"),
		"no expiration":  `{"Version":1,"AccessKeyId":"ASIAEXAMPLE","SecretAccessKey":"secret-value","SessionToken":"token-value"}`,
		"no token":       `{"Version":1,"AccessKeyId":"ASIAEXAMPLE","SecretAccessKey":"secret-value","Expiration":"2026-12-16T00:00:00Z"}`,
		"wrong version":  strings.Replace(credentialsJSON("2026-12-16T00:00:00Z"), `"Version":1`, `"Version":2`, 1),
		"unknown field":  strings.Replace(credentialsJSON("2026-12-16T00:00:00Z"), `{`, `{"Extra":"secret-value",`, 1),
		"not json":       "secret-value",
		"oversized file": credentialsJSON("2026-12-16T00:00:00Z") + strings.Repeat(" ", maxFileBytes),
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := FileProvider{Path: writeFile(t, body), Now: func() time.Time { return now }}.Retrieve(context.Background())
			if !errors.Is(err, ErrInvalidCredentialsFile) {
				t.Fatalf("want ErrInvalidCredentialsFile, got %v", err)
			}
			if strings.Contains(err.Error(), "secret-value") || strings.Contains(err.Error(), "token-value") {
				t.Fatalf("error echoes file contents: %v", err)
			}
		})
	}
}

func TestRetrieveReportsMissingFile(t *testing.T) {
	_, err := FileProvider{Path: filepath.Join(t.TempDir(), "absent.json")}.Retrieve(context.Background())
	if !errors.Is(err, ErrInvalidCredentialsFile) || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("want a missing-file error, got %v", err)
	}
}

// The cache re-reads the file once cached credentials have less than six hours left, so a refreshed file takes over.
func TestLoadConfigUsesOnlyTheFileAndRereadsIt(t *testing.T) {
	path := writeFile(t, credentialsJSON(time.Now().Add(5*time.Hour).UTC().Format(time.RFC3339)))
	t.Setenv(CredentialsFileEnv, path)
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIASHOULDNOTBEUSED")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "unused")
	config, err := LoadConfig(context.Background(), awsconfig.WithRegion("ap-southeast-1"))
	if err != nil {
		t.Fatal(err)
	}
	first, err := config.Credentials.Retrieve(context.Background())
	if err != nil || first.AccessKeyID != "ASIAEXAMPLE" {
		t.Fatalf("first retrieve: %+v %v", first, err)
	}
	refreshed := strings.Replace(credentialsJSON(time.Now().Add(12*time.Hour).UTC().Format(time.RFC3339)), "ASIAEXAMPLE", "ASIAREFRESHED", 1)
	if err := os.WriteFile(path, []byte(refreshed), 0o600); err != nil {
		t.Fatal(err)
	}
	second, err := config.Credentials.Retrieve(context.Background())
	if err != nil || second.AccessKeyID != "ASIAREFRESHED" {
		t.Fatalf("second retrieve did not re-read the refreshed file: %+v %v", second, err)
	}
	third, err := config.Credentials.Retrieve(context.Background())
	if err != nil || third.AccessKeyID != "ASIAREFRESHED" {
		t.Fatalf("third retrieve: %+v %v", third, err)
	}
}

func TestLoadConfigNeverFallsBackFromABrokenFile(t *testing.T) {
	t.Setenv(CredentialsFileEnv, filepath.Join(t.TempDir(), "absent.json"))
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIASHOULDNOTBEUSED")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "unused")
	config, err := LoadConfig(context.Background(), awsconfig.WithRegion("ap-southeast-1"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := config.Credentials.Retrieve(context.Background()); !errors.Is(err, ErrInvalidCredentialsFile) {
		t.Fatalf("want the file error, got %v", err)
	}
}

func TestLoadConfigKeepsTheDefaultChainWhenUnset(t *testing.T) {
	t.Setenv(CredentialsFileEnv, "")
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIAFROMENVIRONMENT")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "unused")
	config, err := LoadConfig(context.Background(), awsconfig.WithRegion("ap-southeast-1"))
	if err != nil {
		t.Fatal(err)
	}
	credentials, err := config.Credentials.Retrieve(context.Background())
	if err != nil || credentials.AccessKeyID != "AKIAFROMENVIRONMENT" {
		t.Fatalf("default chain not used: %+v %v", credentials, err)
	}
}
