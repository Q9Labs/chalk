// Package awsidentity loads the AWS SDK configuration for every Chalk AWS adapter.
//
// On EC2 the SDK's default chain reads the instance role from the metadata service. A host outside AWS has no
// metadata service, so its credential refresher (IAM Roles Anywhere on the DigitalOcean meeting host) writes
// temporary role credentials to a file in the credential_process JSON format, and CHALK_AWS_CREDENTIALS_FILE
// names that file. The API image has no shell, so the SDK's own credential_process support cannot run here.
package awsidentity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
)

// CredentialsFileEnv names the credentials file. Unset keeps the SDK's default chain.
const CredentialsFileEnv = "CHALK_AWS_CREDENTIALS_FILE"

// The refresher writes 12-hour sessions every 15 minutes. Re-reading the file once cached credentials have less
// than six hours left keeps at least six hours of validity in use, as EC2 instance-role credentials do, so a
// presigned link with a long startup deadline never outlives its signature.
const refreshWindow = 6 * time.Hour

const maxFileBytes = 16 << 10

// LoadConfig is awsconfig.LoadDefaultConfig with the credentials file, when one is configured, as the only
// credential source. A configured file never falls back to another source.
func LoadConfig(ctx context.Context, optFns ...func(*awsconfig.LoadOptions) error) (aws.Config, error) {
	path := strings.TrimSpace(os.Getenv(CredentialsFileEnv))
	if path == "" {
		return awsconfig.LoadDefaultConfig(ctx, optFns...)
	}
	provider := aws.NewCredentialsCache(FileProvider{Path: path, Now: time.Now}, func(options *aws.CredentialsCacheOptions) {
		options.ExpiryWindow = refreshWindow
	})
	return awsconfig.LoadDefaultConfig(ctx, append(optFns, awsconfig.WithCredentialsProvider(provider))...)
}

// FileProvider reads temporary credentials from a credential_process JSON file on every Retrieve.
type FileProvider struct {
	Path string
	Now  func() time.Time
}

type processCredentials struct {
	Version         int    `json:"Version"`
	AccessKeyID     string `json:"AccessKeyId"`
	SecretAccessKey string `json:"SecretAccessKey"`
	SessionToken    string `json:"SessionToken"`
	Expiration      string `json:"Expiration"`
}

// ErrInvalidCredentialsFile reports an unreadable, malformed or expired file. Messages never carry file contents.
var ErrInvalidCredentialsFile = errors.New("invalid AWS credentials file")

// Retrieve implements aws.CredentialsProvider.
func (p FileProvider) Retrieve(context.Context) (aws.Credentials, error) {
	file, err := os.Open(p.Path)
	if err != nil {
		return aws.Credentials{}, fmt.Errorf("%w: %w", ErrInvalidCredentialsFile, err)
	}
	body, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	_ = file.Close()
	if err != nil {
		return aws.Credentials{}, fmt.Errorf("%w: read failed", ErrInvalidCredentialsFile)
	}
	if len(body) > maxFileBytes {
		return aws.Credentials{}, fmt.Errorf("%w: larger than %d bytes", ErrInvalidCredentialsFile, maxFileBytes)
	}
	var value processCredentials
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return aws.Credentials{}, fmt.Errorf("%w: not credential_process JSON", ErrInvalidCredentialsFile)
	}
	if value.Version != 1 || value.AccessKeyID == "" || value.SecretAccessKey == "" || value.SessionToken == "" {
		return aws.Credentials{}, fmt.Errorf("%w: needs Version 1, AccessKeyId, SecretAccessKey and SessionToken", ErrInvalidCredentialsFile)
	}
	expires, err := time.Parse(time.RFC3339, value.Expiration)
	if err != nil {
		return aws.Credentials{}, fmt.Errorf("%w: Expiration is not RFC 3339", ErrInvalidCredentialsFile)
	}
	now := time.Now
	if p.Now != nil {
		now = p.Now
	}
	if !expires.After(now()) {
		return aws.Credentials{}, fmt.Errorf("%w: expired at %s; the host credential refresher is not running", ErrInvalidCredentialsFile, expires.UTC().Format(time.RFC3339))
	}
	return aws.Credentials{
		AccessKeyID:     value.AccessKeyID,
		SecretAccessKey: value.SecretAccessKey,
		SessionToken:    value.SessionToken,
		Source:          "ChalkCredentialsFile",
		CanExpire:       true,
		Expires:         expires,
	}, nil
}
