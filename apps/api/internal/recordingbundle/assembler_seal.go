package recordingbundle

// Seal transfers the immutable sealed representation without paying for
// Snapshot's defensive payload copy. The assembler is closed at this point and
// callers must treat the byte and payload slices as immutable.
func (a *Assembler) Seal() (SealedBundle, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.closed {
		return SealedBundle{}, ErrAssemblerNotClosed
	}
	if a.sealed == nil {
		if a.closeErr != nil {
			return SealedBundle{}, a.closeErr
		}
		return SealedBundle{}, ErrAssemblerNotClosed
	}
	return *a.sealed, nil
}
