package httpapi

import (
	"context"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// withCountryHint records a Tenant's server's hint of where the people in a new Episode are, so it is
// placed near them rather than near the server. Only a backend caller is trusted with it: a person's own
// device is placed by the edge's country alone, so it cannot pick its node. A hint the table does not know
// never fails the request: the Episode is placed as if none were given, and a warning names the hint.
func withCountryHint(ctx context.Context, tenantID, spaceID utilities.ID, hint string) context.Context {
	if hint == "" || !backendCaller(ctx) {
		return ctx
	}
	code, recognized := normalizeCountryHint(hint)
	if !recognized {
		observability.RequestLogger(ctx).WarnContext(ctx, "Unrecognized country hint on a new Episode", "event", "chalk_sfu.country_hint_unrecognized",
			"tenant_id", tenantID.String(), "space_id", spaceID.String(), "country_hint", safeCountryHint(hint))
		return ctx
	}
	if code == "" {
		return ctx
	}
	return mediaplane.WithCallerCountry(ctx, code)
}

// normalizeCountryHint turns an ISO 3166-1 alpha-2 or alpha-3 code, an English country name, or a common
// short form such as KSA, UAE, UK or USA into the alpha-2 code, ignoring case and extra spaces. An empty
// hint and Cloudflare's XX (unknown) and T1 (Tor) are recognized as no country, so code is empty.
func normalizeCountryHint(raw string) (code string, recognized bool) {
	key := countryKey(raw)
	switch key {
	case "", "xx", "t1":
		return "", true
	}
	code, recognized = countryHints[key]
	return code, recognized
}

// countryKey lowercases s, collapses its spaces, and drops a leading "the", so "  The  Netherlands" and
// "netherlands" meet.
func countryKey(s string) string {
	key := strings.ToLower(strings.Join(strings.Fields(s), " "))
	return strings.TrimPrefix(key, "the ")
}

// safeCountryHint keeps a hint fit for a log line: printable ASCII only, at most 32 characters.
func safeCountryHint(hint string) string {
	var out strings.Builder
	for _, r := range hint {
		if out.Len() == 32 {
			break
		}
		if r >= 0x20 && r < 0x7f {
			out.WriteRune(r)
		} else {
			out.WriteByte('?')
		}
	}
	return out.String()
}

// countryAliases are the short forms people write for a country more often than its codes.
var countryAliases = map[string]string{
	"KSA":              "SA",
	"UAE":              "AE",
	"UK":               "GB",
	"U.K.":             "GB",
	"Great Britain":    "GB",
	"Britain":          "GB",
	"England":          "GB",
	"Scotland":         "GB",
	"Wales":            "GB",
	"Northern Ireland": "GB",
	"US":               "US",
	"U.S.":             "US",
	"U.S.A.":           "US",
	"Holland":          "NL",
	"Emirates":         "AE",
}
