package recordingbundle

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

func validateIdentifier(name, value string, required bool) error {
	if !required && value == "" {
		return nil
	}
	if strings.TrimSpace(value) == "" || len(value) > MaxIdentifierBytes || !utf8.ValidString(value) {
		return fmt.Errorf("%w: %s is invalid", ErrInvalidBundle, name)
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("%w: %s contains a control character", ErrInvalidBundle, name)
		}
	}
	return nil
}

func (r TimeRange) validate(name string) error {
	if r.StartMilliseconds < 0 || r.EndMilliseconds < r.StartMilliseconds {
		return fmt.Errorf("%w: %s range is invalid", ErrInvalidBundle, name)
	}
	return nil
}

// KnownBundleVersion reports whether this package can strictly validate and
// canonicalize the schema. v2 remains the deployment default while v3 support
// is introduced behind explicit capture-envelope selection.
func KnownBundleVersion(version string) bool {
	return version == Version || version == VersionV3 || version == LegacyVersion
}

// BinaryBundleVersion reports whether the schema uses the binary container.
func BinaryBundleVersion(version string) bool {
	return version == Version || version == VersionV3
}
