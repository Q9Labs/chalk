package accessgrants_test

import (
	"context"
	"crypto/ed25519"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
)

// The media plane tells two pages that were given one connection apart by this ID, so a page must keep it when it renews.
func TestARenewedCredentialKeepsItsIDAndASecondHandOutGetsItsOwn(t *testing.T) {
	fixture := newCredentialFixture(t)
	ctx := context.Background()
	issuer, err := accessgrants.NewIssuer(accessgrants.IssuerConfig{Issuer: testIssuer, KeyID: testKeyID, PrivateKey: ed25519.PrivateKey(fixture.privateKey), Now: func() time.Time { return testNow }})
	if err != nil {
		t.Fatal(err)
	}
	verify := func(token string) accessgrants.Subject {
		t.Helper()
		subject, err := fixture.verifier.Verify(ctx, token)
		if err != nil {
			t.Fatal(err)
		}
		return subject
	}
	first := verify(fixture.token)
	renewed, err := issuer.Issue(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	if got := verify(renewed.Token); first.CredentialID == "" || got.CredentialID != first.CredentialID {
		t.Fatalf("renewed credential ID = %q, want %q", got.CredentialID, first.CredentialID)
	}
	second, err := issuer.Issue(ctx, fixture.subject)
	if err != nil {
		t.Fatal(err)
	}
	if got := verify(second.Token); got.CredentialID == first.CredentialID {
		t.Fatal("two hand-outs of one connection share a credential ID")
	}
}

// withoutCredentialID leaves what a credential was issued for.
func withoutCredentialID(subject accessgrants.Subject) accessgrants.Subject {
	subject.CredentialID = ""
	return subject
}
