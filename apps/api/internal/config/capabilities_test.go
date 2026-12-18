package config

import "testing"

func TestPresentingKeynoteNeedsOffice(t *testing.T) {
	t.Setenv(PresentingOfficeEnabled, "false")
	t.Setenv(PresentingKeynoteEnabled, "true")
	if capabilities, err := loadCapabilityConfig("local"); err != nil || capabilities.PresentingOffice || capabilities.PresentingKeynote {
		t.Fatalf("keynote stayed on without office: %+v, %v", capabilities, err)
	}
}

func TestAMisspelledCapabilityFlagIsRefused(t *testing.T) {
	t.Setenv(PresentingOfficeEnabled, "maybe")
	if _, err := loadCapabilityConfig("local"); err == nil {
		t.Fatal("invalid office flag was accepted")
	}
}
