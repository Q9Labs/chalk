package worker

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

// Lambda puts the execution role's credentials in the runtime's environment. The renderer never calls AWS, and
// where Lambda denies prctl the parser child shares this process's uid, so it could read them from
// /proc/<parent>/environ. Unsetting them is not enough: /proc shows the environment the process was started
// with, so the runtime starts itself again without them.
var lambdaCredentialVariables = []string{
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
}

// DropLambdaCredentials re-executes the renderer without the role credentials when they are present. It only
// returns when there was nothing to drop or the exec failed.
func DropLambdaCredentials() error {
	environment, dropped := withoutLambdaCredentials(os.Environ())
	if !dropped {
		return nil
	}
	executable, err := os.Executable()
	if err != nil {
		return fmt.Errorf("locate renderer executable: %w", err)
	}
	if err := syscall.Exec(executable, os.Args, environment); err != nil {
		return fmt.Errorf("restart renderer without role credentials: %w", err)
	}
	return nil
}

func withoutLambdaCredentials(environment []string) ([]string, bool) {
	kept := make([]string, 0, len(environment))
	for _, entry := range environment {
		name, _, _ := strings.Cut(entry, "=")
		if isLambdaCredential(name) {
			continue
		}
		kept = append(kept, entry)
	}
	return kept, len(kept) != len(environment)
}

func isLambdaCredential(name string) bool {
	for _, credential := range lambdaCredentialVariables {
		if name == credential {
			return true
		}
	}
	return false
}
