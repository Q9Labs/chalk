package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"
)

// throwawayCaptureCA is a fresh CA for one test, base64-encoded as controller.env holds it.
func throwawayCaptureCA(t *testing.T) (certificate, key string) {
	t.Helper()
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	authority := &x509.Certificate{
		SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "throwaway-capture-ca"}, IsCA: true, BasicConstraintsValid: true,
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(60 * 24 * time.Hour), KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, authority, authority, &signer.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	private, err := x509.MarshalPKCS8PrivateKey(signer)
	if err != nil {
		t.Fatal(err)
	}
	encode := func(kind string, bytes []byte) string {
		return base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: bytes}))
	}
	return encode("CERTIFICATE", der), encode("PRIVATE KEY", private)
}

func TestTheControllerSignsWindowCaptureIdentitiesWithTheInlineCA(t *testing.T) {
	certificate, key := throwawayCaptureCA(t)
	t.Setenv("CHALK_SFU_WINDOW_CAPTURE_CA_CERT", certificate)
	t.Setenv("CHALK_SFU_WINDOW_CAPTURE_CA_KEY", key)
	issuer, err := loadCaptureIssuer("production")
	if err != nil || issuer == nil {
		t.Fatalf("loadCaptureIssuer = %v, %v", issuer, err)
	}
	if issued, _, err := issuer.Issue("window-sfu-0193"); err != nil || len(issued) == 0 {
		t.Fatalf("Issue = %d bytes, %v", len(issued), err)
	}
}

func TestWithoutTheCaptureCAWindowNodesRunNoCaptureWorker(t *testing.T) {
	t.Setenv("CHALK_SFU_WINDOW_CAPTURE_CA_CERT", "")
	t.Setenv("CHALK_SFU_WINDOW_CAPTURE_CA_KEY", "")
	if issuer, err := loadCaptureIssuer("production"); issuer != nil || err != nil {
		t.Fatalf("loadCaptureIssuer = %v, %v", issuer, err)
	}
}

func TestAHalfOrMalformedCaptureCAFailsWithoutQuotingIt(t *testing.T) {
	certificate, key := throwawayCaptureCA(t)
	secret := "SECRET-KEY-MATERIAL"
	for name, settings := range map[string][2]string{
		"only the certificate": {certificate, ""},
		"only the key":         {"", key},
		"a key not base64":     {certificate, secret + "!"},
		"a key not PEM":        {certificate, base64.StdEncoding.EncodeToString([]byte(secret))},
	} {
		t.Setenv("CHALK_SFU_WINDOW_CAPTURE_CA_CERT", settings[0])
		t.Setenv("CHALK_SFU_WINDOW_CAPTURE_CA_KEY", settings[1])
		_, err := loadCaptureIssuer("production")
		if err == nil {
			t.Fatalf("%s: loaded", name)
		}
		for _, value := range []string{secret, settings[1][:min(len(settings[1]), 16)], certificate[:16]} {
			if value != "" && strings.Contains(err.Error(), value) {
				t.Fatalf("%s: the error %q quotes a value", name, err)
			}
		}
	}
}
