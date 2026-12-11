package media

import (
	"fmt"
	"log/slog"
	"net"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// udpShard is one UDP media port of the node. Each shard has its own socket, its own batched
// reader and writer and its own ICE mux, so the packets of the sessions pinned to it never wait on
// another shard's locks or goroutines, and the node's UDP work spreads over its cores. A session
// is pinned to one shard when it is created, and its ICE candidate names that shard's port.
type udpShard struct {
	conn  *net.UDPConn
	media net.PacketConn // conn, or the batching wrapper around it
	mux   ice.UDPMux
}

// listenShards binds count UDP ports from address: the address's port and the ones after it, or
// a free port each when the address names port 0. It reports the socket buffers the kernel
// granted the first shard; every shard asks for the same.
func listenShards(address string, count, receive, send int, log *slog.Logger) (shards []*udpShard, receiveBuffer, sendBuffer int, err error) {
	base, err := net.ResolveUDPAddr("udp4", address)
	if err != nil {
		return nil, 0, 0, fmt.Errorf("resolve UDP address %q: %w", address, err)
	}
	for index := range count {
		local := *base
		if base.Port != 0 {
			local.Port = base.Port + index
		}
		conn, err := net.ListenUDP("udp4", &local)
		if err != nil {
			closeShards(shards)
			return nil, 0, 0, fmt.Errorf("listen on UDP %q: %w", local.String(), err)
		}
		shardLog := log.With("udpShard", index)
		granted, sent := receiveSocketBuffer.size(conn, receive, shardLog), sendSocketBuffer.size(conn, send, shardLog)
		if index == 0 {
			receiveBuffer, sendBuffer = granted, sent
		}
		media := newMediaConn(conn)
		shards = append(shards, &udpShard{conn: conn, media: media, mux: webrtc.NewICEUDPMux(nil, media)})
	}
	return shards, receiveBuffer, sendBuffer, nil
}

// closeShards closes every shard's mux and socket.
func closeShards(shards []*udpShard) {
	for _, shard := range shards {
		_ = shard.mux.Close()
		_ = shard.conn.Close()
	}
}

// shardCounters sums the batched sockets' counts over the shards (see batchConn.counters).
func shardCounters(shards []*udpShard) (refused, truncated, droppedAudio, droppedVideo uint64, known bool) {
	for _, shard := range shards {
		socket, ok := shard.media.(interface {
			counters() (refused, truncated, droppedAudio, droppedVideo uint64)
		})
		if !ok {
			continue
		}
		r, t, a, v := socket.counters()
		refused, truncated, droppedAudio, droppedVideo, known = refused+r, truncated+t, droppedAudio+a, droppedVideo+v, true
	}
	return refused, truncated, droppedAudio, droppedVideo, known
}

// pickShard is the shard with the fewest live sessions, the first of equals. The caller holds n.mu.
func (n *Node) pickShard() *udpShard {
	counts := make(map[*udpShard]int, len(n.shards))
	for _, session := range n.sessions {
		counts[session.shard]++
	}
	best := n.shards[0]
	for _, shard := range n.shards[1:] {
		if counts[shard] < counts[best] {
			best = shard
		}
	}
	return best
}

// UDPPorts are the bound media ports, one per shard, in shard order.
func (n *Node) UDPPorts() []int {
	ports := make([]int, len(n.shards))
	for index, shard := range n.shards {
		ports[index] = shard.conn.LocalAddr().(*net.UDPAddr).Port
	}
	return ports
}
