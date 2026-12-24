//go:build !linux

package recorderworker

func takeHostLock(string) error { return errHostLockUnsupported }
