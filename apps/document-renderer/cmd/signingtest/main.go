package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

type signedRequest struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

func main() {
	if len(os.Args) != 6 {
		fmt.Fprintln(os.Stderr, "usage: signingtest <secret> <environment> <release> <audience> <journey>")
		os.Exit(2)
	}
	secret, environment, release, audience, journey := os.Args[1], os.Args[2], os.Args[3], os.Args[4], os.Args[5]
	method, path := "POST", "/internal/v1/presenting/render/claim"
	body := []byte(`{"job_id":"00000000-0000-0000-0000-000000000001"}`)
	bodyDigest := sha256.Sum256(body)
	bodySHA := hex.EncodeToString(bodyDigest[:])
	timestamp := strconv.FormatInt(time.Now().Unix(), 10)
	nonce := "signingtest-nonce-0001"
	traceparent := "00-1234567890abcdef1234567890abcdef-abcdef1234567890-01"
	tracestate := "interop=trace-state"
	canonical := strings.Join([]string{method, path, bodySHA, timestamp, nonce, environment, release, "document-renderer", journey, traceparent, tracestate, audience}, "\n")
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(canonical))
	headers := map[string]string{
		"Authorization":                "Chalk-Workload-HMAC " + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)),
		"X-Chalk-Workload-Timestamp":   timestamp,
		"X-Chalk-Workload-Nonce":       nonce,
		"X-Chalk-Workload-Body-SHA256": bodySHA,
		"X-Chalk-Workload-Environment": environment,
		"X-Chalk-Workload-Release":     release,
		"X-Chalk-Workload-Role":        "document-renderer",
		"X-Chalk-Workload-Audience":    audience,
		"X-Chalk-Journey-ID":           journey,
		"traceparent":                  traceparent,
		"tracestate":                   tracestate,
	}
	encoded, err := json.Marshal(signedRequest{Method: method, Path: path, Headers: headers, Body: string(body)})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(string(encoded))
}
