package recordingbundle

// payloadArena stores accepted packet payloads in large slabs. A bundle can
// contain thousands of small RTP payloads; one allocation per packet dominates
// recorder GC cost even though the payload still has to be copied once for
// ownership. The arena is released when the assembler seals because canonical
// validation leaves no references to this input storage.
type payloadArena struct {
	slab   []byte
	offset int
}

const payloadArenaSlabBytes = 64 << 10

func (a *payloadArena) append(payload []byte) []byte {
	if len(payload) == 0 {
		return nil
	}
	if len(payload) > payloadArenaSlabBytes/2 {
		return append([]byte(nil), payload...)
	}
	if len(a.slab)-a.offset < len(payload) {
		a.slab = make([]byte, payloadArenaSlabBytes)
		a.offset = 0
	}
	out := a.slab[a.offset : a.offset+len(payload)]
	copy(out, payload)
	a.offset += len(payload)
	return out
}
