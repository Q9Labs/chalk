//go:build linux

package media

import (
	"net/netip"
	"testing"
)

func benchPeer(index int) netip.AddrPort {
	return netip.AddrPortFrom(netip.AddrFrom4([4]byte{10, byte(index >> 8), byte(index), 1}), uint16(40000+index))
}

func TestBatchPlanGroupsPeersInArrivalOrder(t *testing.T) {
	conn := &batchConn{gso: true, touched: make([]int, 0, peerBuckets)}
	peers := []netip.AddrPort{benchPeer(1), benchPeer(2), benchPeer(3)}
	sequence := []int{0, 1, 0, 2, 1, 0, 2, 1}
	entries := make([]*queued, len(sequence))
	for i, peer := range sequence {
		entries[i] = &queued{addr: peers[peer], n: 1000}
		copy(entries[i].buf[:2], []byte{byte(i), byte(i >> 8)})
	}
	conn.plan(entries)
	if len(conn.order) != len(entries) {
		t.Fatalf("planned %d of %d entries", len(conn.order), len(entries))
	}
	completed := map[netip.AddrPort]bool{}
	positions := map[netip.AddrPort][]int{}
	last := netip.AddrPort{}
	for position, index := range conn.order {
		addr := entries[index].addr
		if addr != last {
			if completed[addr] {
				t.Fatalf("peer %v is not contiguous in %v", addr, conn.order)
			}
			if position > 0 {
				completed[last] = true
			}
			last = addr
		}
		positions[addr] = append(positions[addr], int(index))
	}
	for addr, got := range positions {
		want := []int{}
		for i, peer := range sequence {
			if peers[peer] == addr {
				want = append(want, i)
			}
		}
		if len(got) != len(want) {
			t.Fatalf("peer %v has %d entries, want %d", addr, len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("peer %v arrival order %v, want %v", addr, got, want)
			}
		}
	}
}

func TestBatchPlanFallsBackWhenPeerTableIsFull(t *testing.T) {
	conn := &batchConn{gso: true, touched: make([]int, 0, peerBuckets)}
	entries := make([]*queued, peerBuckets+1)
	for i := range entries {
		entries[i] = &queued{addr: benchPeer(i), n: 1000}
	}
	conn.plan(entries)
	if len(conn.order) != len(entries) {
		t.Fatalf("planned %d of %d entries", len(conn.order), len(entries))
	}
	for i, index := range conn.order {
		if int(index) != i {
			t.Fatalf("single-packet peers not in sorted order at %d: %v", i, conn.order)
		}
	}
}

// BenchmarkBatchConnPlan measures the per-flush grouping pass alone: a full
// ring of interleaved audio and video datagrams to 24 peers.
func BenchmarkBatchConnPlan(b *testing.B) {
	const peers = 24
	conn := &batchConn{gso: true, touched: make([]int, 0, peerBuckets)}
	entries := make([]*queued, batchRing)
	for i := range entries {
		n := 1150
		if i%5 == 0 {
			n = 140
		}
		entries[i] = &queued{addr: benchPeer(i * 7 % peers), n: n}
	}
	b.ReportAllocs()
	for b.Loop() {
		conn.plan(entries)
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(len(entries)), "ns/planned-pkt")
}
