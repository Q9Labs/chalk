package recorderarchive

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

func TestPresignCDNSignsCannedPolicyWithSHA256(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pemKey := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	cdn, err := NewCDN("https://archive.example.com", "K2JCJMDEHXQW5F", base64.StdEncoding.EncodeToString(pemKey))
	if err != nil {
		t.Fatal(err)
	}
	digest := strings.Repeat("ab", 32)
	archive := recorderfleet.ArchiveSpec{Bucket: "chalk-recorder-archive", Key: "recorder/capture/" + digest + ".tar.gz", SHA256: digest, Region: "nyc3"}
	now := time.Unix(1_800_000_000, 0)

	signed, err := cdn.PresignCDN(archive, 10*time.Minute, now)
	if err != nil {
		t.Fatal(err)
	}

	link, err := url.Parse(signed)
	if err != nil {
		t.Fatal(err)
	}
	resource := "https://archive.example.com/recorder/capture/" + digest + ".tar.gz"
	if got := link.Scheme + "://" + link.Host + link.Path; got != resource {
		t.Fatalf("resource = %q, want %q", got, resource)
	}
	query := link.Query()
	expires := now.Add(15 * time.Minute).Unix()
	if got := query.Get("Hash-Algorithm"); got != "SHA256" {
		t.Fatalf("Hash-Algorithm = %q, want SHA256", got)
	}
	if got := query.Get("Expires"); got != strconv.FormatInt(expires, 10) {
		t.Fatalf("Expires = %q, want %d", got, expires)
	}
	if got := query.Get("Key-Pair-Id"); got != "K2JCJMDEHXQW5F" {
		t.Fatalf("Key-Pair-Id = %q", got)
	}
	if query.Has("Policy") {
		t.Fatal("canned policy link must not carry a Policy parameter")
	}

	// CloudFront swaps base64's +, = and / for -, _ and ~ in the Signature parameter.
	signature, err := base64.StdEncoding.DecodeString(strings.NewReplacer("-", "+", "_", "=", "~", "/").Replace(query.Get("Signature")))
	if err != nil {
		t.Fatalf("decode Signature: %v", err)
	}
	policy := fmt.Sprintf(`{"Statement":[{"Resource":%q,"Condition":{"DateLessThan":{"AWS:EpochTime":%d}}}]}`, resource, expires)
	hashed := sha256.Sum256([]byte(policy))
	if err := rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, hashed[:], signature); err != nil {
		t.Fatalf("Signature is not an RSA SHA-256 signature of the canned policy: %v", err)
	}
}
