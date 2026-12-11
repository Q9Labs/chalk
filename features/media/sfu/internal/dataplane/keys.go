// Package dataplane is Chalk's own SRTP media path. Upstream Pion keeps signaling, ICE and the
// DTLS handshake; this package takes the SRTP keys that handshake negotiated, through hooks
// upstream Pion exposes, so the node can protect and unprotect media itself.
package dataplane

import (
	"bytes"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"

	"github.com/pion/dtls/v3/pkg/crypto/prf"
	"github.com/pion/dtls/v3/pkg/protocol/extension"
	"github.com/pion/dtls/v3/pkg/protocol/handshake"
	"github.com/pion/webrtc/v4"
)

// Profile is a negotiated SRTP protection profile (RFC 5764, RFC 7714).
type Profile uint16

const (
	ProfileAES128CMHMACSHA180 Profile = 0x0001
	ProfileAEADAES128GCM      Profile = 0x0007
	ProfileAEADAES256GCM      Profile = 0x0008
)

// keyLengths are the master key and salt bytes of a profile.
func (p Profile) keyLengths() (key, salt int, ok bool) {
	switch p {
	case ProfileAES128CMHMACSHA180:
		return 16, 14, true
	case ProfileAEADAES128GCM:
		return 16, 12, true
	case ProfileAEADAES256GCM:
		return 32, 12, true
	}
	return 0, 0, false
}

// Keys are one DTLS association's SRTP master keys, seen from the node, which is the DTLS server.
type Keys struct {
	Profile Profile
	// Local protects what the node sends (the server write key); Remote unprotects what it receives.
	LocalKey, LocalSalt, RemoteKey, RemoteSalt []byte
}

// KeyExport collects what one DTLS handshake reveals through upstream Pion's hooks: the server
// random, cipher suite and SRTP profile from the ServerHello the node sends, and the master secret
// from the key log. Both describe the peer connection's single handshake, so a KeyExport serves
// exactly one peer connection.
type KeyExport struct {
	mu           sync.Mutex
	serverRandom [handshake.RandomLength]byte
	suite        uint16
	profile      Profile
	sawHello     bool
	clientRandom []byte
	masterSecret []byte
}

// Configure installs the hooks on settings, which must build exactly one peer connection.
func (k *KeyExport) Configure(settings *webrtc.SettingEngine) {
	settings.SetDTLSKeyLogWriter(k)
	settings.SetDTLSServerHelloMessageHook(func(hello handshake.MessageServerHello) handshake.Message {
		k.observeServerHello(&hello)
		return &hello
	})
}

func (k *KeyExport) observeServerHello(hello *handshake.MessageServerHello) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.serverRandom = hello.Random.MarshalFixed()
	if hello.CipherSuiteID != nil {
		k.suite = *hello.CipherSuiteID
	}
	for _, ext := range hello.Extensions {
		if srtp, ok := ext.(*extension.UseSRTP); ok && len(srtp.ProtectionProfiles) == 1 {
			k.profile = Profile(srtp.ProtectionProfiles[0])
		}
	}
	k.sawHello = true
}

// Write takes one NSS key log line, "CLIENT_RANDOM <client random> <master secret>".
func (k *KeyExport) Write(line []byte) (int, error) {
	fields := bytes.Fields(line)
	if len(fields) != 3 || string(fields[0]) != "CLIENT_RANDOM" {
		return len(line), nil
	}
	clientRandom, err := hex.DecodeString(string(fields[1]))
	if err != nil {
		return 0, err
	}
	secret, err := hex.DecodeString(string(fields[2]))
	if err != nil {
		return 0, err
	}
	k.mu.Lock()
	k.clientRandom, k.masterSecret = clientRandom, secret
	k.mu.Unlock()
	return len(line), nil
}

var errIncompleteHandshake = errors.New("dataplane: the DTLS handshake revealed no SRTP keys")

// Keys computes the SRTP keying material, RFC 5705's PRF(master secret, "EXTRACTOR-dtls_srtp",
// client random + server random), split as RFC 5764 lays it out.
func (k *KeyExport) Keys() (Keys, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.sawHello || len(k.masterSecret) == 0 || len(k.clientRandom) != handshake.RandomLength {
		return Keys{}, errIncompleteHandshake
	}
	keyLength, saltLength, ok := k.profile.keyLengths()
	if !ok {
		return Keys{}, fmt.Errorf("dataplane: SRTP profile %#04x is not supported", uint16(k.profile))
	}
	hash, ok := prfHash(k.suite)
	if !ok {
		return Keys{}, fmt.Errorf("dataplane: DTLS cipher suite %#04x has no known PRF hash", k.suite)
	}
	seed := append(append([]byte("EXTRACTOR-dtls_srtp"), k.clientRandom...), k.serverRandom[:]...)
	material, err := prf.PHash(k.masterSecret, seed, 2*(keyLength+saltLength), hash)
	if err != nil {
		return Keys{}, err
	}
	clientKey, serverKey := material[:keyLength], material[keyLength:2*keyLength]
	clientSalt, serverSalt := material[2*keyLength:2*keyLength+saltLength], material[2*keyLength+saltLength:]
	return Keys{Profile: k.profile, LocalKey: serverKey, LocalSalt: serverSalt, RemoteKey: clientKey, RemoteSalt: clientSalt}, nil
}

// prfHash is the TLS 1.2 PRF hash of a DTLS cipher suite: SHA-384 for the AES-256-GCM suites and
// SHA-256 for the rest that Pion offers.
func prfHash(suite uint16) (prf.HashFunc, bool) {
	switch suite {
	case 0xc02c, 0xc030: // ECDHE_{ECDSA,RSA}_WITH_AES_256_GCM_SHA384
		return sha512.New384, true
	case 0xc02b, 0xc02f, 0xc00a, 0xc014, 0xcca8, 0xcca9: // AES-128-GCM, AES-256-CBC-SHA, ChaCha20-Poly1305
		return sha256.New, true
	}
	return nil, false
}
