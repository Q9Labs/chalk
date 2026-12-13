package workeridentity

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"regexp"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/spiffe"
)

var colocatedNode = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

// ColocatedIssuer signs the identity of the capture worker beside one SFU node with the capture CA, the certificate
// `infrastructure/sfu/certs <env> capture-worker <node>` makes: a fresh P-256 key, client authentication only, and
// the SPIFFE ID of ColocatedWorkerID(environment, node). The window controller issues one for each node it creates,
// because a node made from a snapshot learns its ID only when it boots.
type ColocatedIssuer struct {
	ca          *x509.Certificate
	key         crypto.Signer
	trustDomain string
	environment string
	lifetime    time.Duration
	now         func() time.Time
}

func NewColocatedIssuer(caPEM, keyPEM []byte, trustDomain, environment string, lifetime time.Duration) (*ColocatedIssuer, error) {
	block, _ := pem.Decode(caPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, errors.New("capture CA certificate is not PEM")
	}
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil || !ca.IsCA {
		return nil, errors.New("capture CA certificate is not a CA")
	}
	block, _ = pem.Decode(keyPEM)
	if block == nil {
		return nil, errors.New("capture CA key is not PEM")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		parsed, err = x509.ParseECPrivateKey(block.Bytes)
	}
	key, ok := parsed.(crypto.Signer)
	if err != nil || !ok {
		return nil, errors.New("capture CA key is not a signing key")
	}
	public, err := x509.MarshalPKIXPublicKey(key.Public())
	if err != nil || string(public) != string(ca.RawSubjectPublicKeyInfo) {
		return nil, errors.New("capture CA key does not match its certificate")
	}
	if _, err := spiffe.NewVerifier(trustDomain, environment); err != nil || lifetime <= 0 {
		return nil, errors.New("capture identity needs a trust domain, an environment and a lifetime")
	}
	return &ColocatedIssuer{ca: ca, key: key, trustDomain: trustDomain, environment: environment, lifetime: lifetime, now: time.Now}, nil
}

// Issue returns the PEM certificate and PKCS #8 key of the worker beside node. It refuses a certificate the CA
// would outlive no part of: one that would expire after the CA does.
func (i *ColocatedIssuer) Issue(node string) (certificatePEM, keyPEM []byte, err error) {
	if !colocatedNode.MatchString(node) {
		return nil, nil, fmt.Errorf("%q is not an SFU node ID", node)
	}
	now := i.now()
	notAfter := now.Add(i.lifetime)
	if notAfter.After(i.ca.NotAfter) {
		return nil, nil, errors.New("the capture CA expires before a worker certificate would")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, nil, err
	}
	uri, err := url.Parse(spiffe.URI(i.trustDomain, i.environment, RoleCapture, ColocatedWorkerID(i.environment, node).String()))
	if err != nil {
		return nil, nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "chalk-" + i.environment + "-capture-" + node},
		NotBefore:    now.Add(-5 * time.Minute), NotAfter: notAfter,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		URIs:                  []*url.URL{uri},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, i.ca, &key.PublicKey, i.key)
	if err != nil {
		return nil, nil, err
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private}), nil
}
