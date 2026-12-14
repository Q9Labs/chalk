package workeridentity

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/spiffe"
)

// infrastructure/sfu/test_deploy.py pins the same value for the certificate `certs bench capture-worker sfu-1` makes.
func TestColocatedWorkerIDMatchesTheDeploy(t *testing.T) {
	if got := ColocatedWorkerID("bench", "sfu-1").String(); got != "5bf8647d-4fac-8dd9-86a0-411de7850d79" {
		t.Fatalf("ColocatedWorkerID(bench, sfu-1) = %s", got)
	}
}

func TestColocatedIssuerSignsTheNodesWorkerIdentity(t *testing.T) {
	caPEM, keyPEM := testCaptureCA(t, 30*24*time.Hour)
	issuer, err := NewColocatedIssuer(caPEM, keyPEM, "chalkmeet.com", "production", 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	certificatePEM, workerKeyPEM, err := issuer.Issue("window-sfu-0193")
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(certificatePEM)
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(caPEM)
	if _, err := certificate.Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
		t.Fatalf("the worker certificate does not verify as a client of the capture CA: %v", err)
	}
	if _, err := certificate.Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}); err == nil {
		t.Fatal("the worker certificate can serve TLS")
	}
	verifier, _ := spiffe.NewVerifier("chalkmeet.com", "production")
	identity, err := verifier.VerifyCertificate(certificate, RoleCapture)
	if err != nil || identity.ID != ColocatedWorkerID("production", "window-sfu-0193") {
		t.Fatalf("identity %v %v, want the node's colocated worker", identity, err)
	}
	if lifetime := time.Until(certificate.NotAfter); lifetime < 7*24*time.Hour-time.Minute || lifetime > 7*24*time.Hour {
		t.Fatalf("the certificate lasts %s, want 7 days", lifetime)
	}
	block, _ = pem.Decode(workerKeyPEM)
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil || !key.(*ecdsa.PrivateKey).PublicKey.Equal(certificate.PublicKey) {
		t.Fatalf("the key is not the certificate's: %v", err)
	}

	if _, _, err := issuer.Issue("../etc"); err == nil {
		t.Fatal("issued for a node ID that is not one")
	}
	short, err := NewColocatedIssuer(caPEM, keyPEM, "chalkmeet.com", "production", 31*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := short.Issue("window-sfu-0193"); err == nil {
		t.Fatal("issued a certificate that outlives its CA")
	}
	otherCA, _ := testCaptureCA(t, 30*24*time.Hour)
	if _, err := NewColocatedIssuer(otherCA, keyPEM, "chalkmeet.com", "production", time.Hour); err == nil {
		t.Fatal("accepted a CA key that is not the certificate's")
	}
}

func testCaptureCA(t *testing.T, lifetime time.Duration) (certificatePEM, keyPEM []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "chalk-production-capture-ca"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(lifetime),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private})
}
