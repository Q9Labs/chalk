package r2

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/config"
)

func TestListObjectKeysPagesPrefixResults(t *testing.T) {
	const prefix = "tenants/tenant/recordings/recording/"
	const keyCount = 1123
	const pageSize = 400
	allKeys := make([]string, 0, keyCount+1)
	for i := 0; i < keyCount; i++ {
		allKeys = append(allKeys, fmt.Sprintf("%s%04d.object", prefix, i))
	}
	allKeys = append(allKeys, "tenants/tenant/recordings/other/0000.object")
	matching := allKeys[:keyCount]
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		query := r.URL.Query()
		if query.Get("list-type") != "2" || query.Get("prefix") != prefix {
			http.Error(w, "unexpected list query", http.StatusBadRequest)
			return
		}
		start := 0
		if token := query.Get("continuation-token"); token != "" {
			parsed, err := strconv.Atoi(token)
			if err != nil || parsed < 0 || parsed > len(matching) {
				http.Error(w, "bad continuation", http.StatusBadRequest)
				return
			}
			start = parsed
		}
		end := start + pageSize
		if end > len(matching) {
			end = len(matching)
		}
		var body strings.Builder
		body.WriteString(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`)
		body.WriteString("<Name>bucket</Name><Prefix>" + prefix + "</Prefix>")
		for _, key := range matching[start:end] {
			body.WriteString("<Contents><Key>" + key + "</Key></Contents>")
		}
		body.WriteString(fmt.Sprintf("<KeyCount>%d</KeyCount><MaxKeys>%d</MaxKeys>", end-start, pageSize))
		if end < len(matching) {
			body.WriteString("<IsTruncated>true</IsTruncated><NextContinuationToken>" + strconv.Itoa(end) + "</NextContinuationToken>")
		} else {
			body.WriteString("<IsTruncated>false</IsTruncated>")
		}
		body.WriteString("</ListBucketResult>")
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(body.String()))
	}))
	defer server.Close()
	store, err := NewStore(config.R2Config{
		Bucket: "bucket", Endpoint: server.URL, AccessKeyID: "key", SecretAccessKey: "secret", RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	keys, err := store.ListObjectKeys(context.Background(), prefix)
	if err != nil {
		t.Fatalf("list object keys: %v", err)
	}
	if len(keys) != len(matching) {
		t.Fatalf("listed %d keys, want %d", len(keys), len(matching))
	}
	seen := make(map[string]int, len(keys))
	for _, key := range keys {
		if !strings.HasPrefix(key, prefix) {
			t.Fatalf("listed key outside prefix: %q", key)
		}
		seen[key]++
	}
	for _, key := range matching {
		if seen[key] != 1 {
			t.Fatalf("key %q returned %d times, want once", key, seen[key])
		}
	}
	if requests < 3 {
		t.Fatalf("list requests = %d, want paged requests", requests)
	}
}
