//go:build linux

package media

import (
	"cmp"
	"encoding/binary"
	"net/netip"
	"slices"
)

const peerBuckets = 256

// peerBucket is one open-addressed slot in the writer's grouping table. The
// table replaces sorting every flush: packets of one peer form a linked list in
// arrival order, while the order between peers remains irrelevant.
type peerBucket struct {
	addr netip.AddrPort
	head int32
	tail int32
	used bool
}

func peerBucketIndex(addr netip.AddrPort) int {
	ip := addr.Addr().As4()
	x := binary.LittleEndian.Uint32(ip[:]) ^ uint32(addr.Port())*0x9e3779b1
	x ^= x >> 16
	return int(x & (peerBuckets - 1))
}

// groupByPeer fills c.order with each peer's entries in arrival order, peers in
// the order they first arrived. It reports false, leaving c.order unusable, when
// one flush holds more peers than the table has buckets.
func (c *batchConn) groupByPeer(entries []*queued) bool {
	c.order = c.order[:0]
	c.touched = c.touched[:0]
	placed := true
	for i := range entries {
		if placed = c.place(entries[i].addr, int32(i)); !placed {
			break
		}
	}
	for _, bucket := range c.touched {
		slot := &c.buckets[bucket]
		for at := slot.head; placed && at >= 0; at = c.next[at] {
			c.order = append(c.order, at)
		}
		slot.used = false
	}
	return placed
}

// place appends entry i to its peer's list, claiming a bucket for a new peer.
func (c *batchConn) place(addr netip.AddrPort, i int32) bool {
	c.next[i] = -1
	bucket := peerBucketIndex(addr)
	for range peerBuckets {
		slot := &c.buckets[bucket]
		if !slot.used {
			*slot = peerBucket{addr: addr, head: i, tail: i, used: true}
			c.touched = append(c.touched, bucket)
			return true
		}
		if slot.addr == addr {
			c.next[slot.tail] = i
			slot.tail = i
			return true
		}
		bucket = (bucket + 1) & (peerBuckets - 1)
	}
	return false
}

// sortByPeer is the fallback grouping for a flush with more peers than buckets.
func (c *batchConn) sortByPeer(entries []*queued) {
	c.order = c.order[:0]
	for i := range entries {
		c.order = append(c.order, int32(i))
	}
	slices.SortStableFunc(c.order, func(a, b int32) int {
		if byIP := entries[a].addr.Addr().Compare(entries[b].addr.Addr()); byIP != 0 {
			return byIP
		}
		return cmp.Compare(entries[a].addr.Port(), entries[b].addr.Port())
	})
}
