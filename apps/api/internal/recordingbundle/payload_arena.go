package recordingbundle

import "sync"

// payloadArena stores accepted packet payloads in large slabs. A bundle can
// contain thousands of small RTP payloads; one allocation per packet dominates
// recorder GC cost even though the payload still has to be copied once for
// ownership. The slabs go back to a pool, cleared, when the assembler seals,
// because the sealed bundle's canonical bytes keep no reference to them, so a
// worker recording for hours reuses the same few slabs instead of allocating
// a bundle's worth of them every ten seconds.
type payloadArena struct {
	slab   []byte
	offset int
	slabs  []*[payloadArenaSlabBytes]byte
}

const payloadArenaSlabBytes = 64 << 10

var payloadSlabs = sync.Pool{New: func() any { return new([payloadArenaSlabBytes]byte) }}

func (a *payloadArena) append(payload []byte) []byte {
	if len(payload) == 0 {
		return nil
	}
	if len(payload) > payloadArenaSlabBytes/2 {
		return append([]byte(nil), payload...)
	}
	if len(a.slab)-a.offset < len(payload) {
		slab := payloadSlabs.Get().(*[payloadArenaSlabBytes]byte)
		a.slabs = append(a.slabs, slab)
		a.slab = slab[:]
		a.offset = 0
	}
	out := a.slab[a.offset : a.offset+len(payload) : a.offset+len(payload)]
	copy(out, payload)
	a.offset += len(payload)
	return out
}

// release clears the media out of every slab and returns them to the pool. Nothing may read a payload this arena
// returned afterwards.
func (a *payloadArena) release() {
	for _, slab := range a.slabs {
		clear(slab[:])
		payloadSlabs.Put(slab)
	}
	*a = payloadArena{}
}
