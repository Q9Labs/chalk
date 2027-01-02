package main

import "time"

// formatMessage writes what a person reads: the rule's text, then what this row adds to it.
func formatMessage(item *snapshot) {
	item.Headline, item.Summary, item.Next = message(item.Rule)
	if item.Refused > 0 {
		item.Headline = "Class transcripts are waiting because the speech provider is refusing them"
		// No counts here: the monitor groups by this text, so a changed number would page again.
		item.Summary += " The provider is refusing audio over credit or a rate limit; the transcripts continue by themselves once it accepts again."
		item.Next = "An engineer needs to check the provider account's credit, key limit and daily request limit now."
	}
	if item.Rule == ruleSyncReadiness || item.Rule == ruleSFUReadiness || item.Rule == ruleRuntimeHealth || (item.Rule == ruleCertificateExpiry && item.Value > 0) {
		item.Summary += " Latest readiness reason: " + item.Reason + "."
	}
	if item.Rule == ruleRecordingStalled || item.Rule == ruleRecordingIncomplete || item.Rule == ruleRecordingNearLimit {
		if item.Tenant != "" {
			item.Summary += " Recording: " + item.Tenant + "."
		}
	} else if item.Tenant != "" {
		item.TenantName = safeTenantName(item.TenantName)
		item.Summary = "Tenant: " + item.TenantName + ". " + item.Summary
	}
	if item.ExpiresAt != nil {
		if item.ExpiresAt.Before(time.Now()) {
			item.Next = "The earliest affected source expired at " + item.ExpiresAt.UTC().Format(time.RFC3339) + "; recovery is not promised. An engineer must check what remains now."
		} else {
			item.Next += " Earliest affected source expires at " + item.ExpiresAt.UTC().Format(time.RFC3339) + "."
		}
	}
	if (item.Rule == ruleExport || item.Rule == ruleTranscript) && item.Value > 0 && item.UnknownExpiry > 0 {
		item.Next += " Some source expiry times are unknown; an engineer must check them now."
	}
}
