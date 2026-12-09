"""netlab.py's shaper: one direction of one uplink drops, queues at a rate, delays and then writes packets in order."""

import collections
import os
import random
import struct

MEDIA_PORT = 50000  # The SFU's ICE port, on TCP as well: never moved to the host's loopback.


def is_media(packet):
    """An IPv4 UDP or TCP packet to or from the SFU's ICE port."""
    if len(packet) < 20 or packet[0] >> 4 != 4 or packet[9] not in (6, 17):
        return False
    header = (packet[0] & 0x0F) * 4
    source, destination = struct.unpack_from("!HH", packet, header) if len(packet) >= header + 4 else (0, 0)
    return MEDIA_PORT in (source, destination)


class Direction:
    """One direction of one uplink: drop, queue at the rate, delay, then write in order."""

    def __init__(self, loop, out_fd, seed):
        self.loop, self.out_fd = loop, out_fd
        self.random = random.Random(seed)
        self.shape = {}
        self.busy_until = 0.0
        self.last_release = 0.0
        self.in_burst = False
        self.pending = collections.deque()
        self.timer = None
        self.stats = collections.Counter()

    def drop_reason(self, packet):
        s = self.shape
        if s.get("gone"):
            return "uplink_gone"
        if s.get("drop_all"):
            return "blackout"
        if s.get("block_udp") and len(packet) > 9 and packet[0] >> 4 == 4 and packet[9] == 17:
            return "udp_blocked"
        burst = s.get("burst")
        if burst:
            self.in_burst = self.random.random() >= burst["r"] if self.in_burst else self.random.random() < burst["p"]
            if self.in_burst:
                return "burst"
        loss = s.get("loss", 0)
        if loss and self.random.random() < loss:
            return "loss"
        return None

    def push(self, packet):
        now = self.loop.time()
        self.stats["packets"] += 1
        if self.shape.get("media_only") and not is_media(packet):
            self.write(packet)
            return
        reason = self.drop_reason(packet)
        if reason:
            self.stats[f"dropped_{reason}"] += 1
            return
        s = self.shape
        release = now
        rate = s.get("rate_kbps", 0) * 1000
        if rate:
            start = max(now, self.busy_until)
            if (start - now) * 1000 > s.get("queue_ms", 250):
                self.stats["dropped_queue"] += 1
                return
            self.busy_until = start + len(packet) * 8 / rate
            release = self.busy_until
        jitter = s.get("jitter_ms", 0)
        delay = max(0.0, s.get("delay_ms", 0) + (self.random.gauss(0, jitter) if jitter else 0)) / 1000
        release = max(release + delay, self.last_release)
        self.last_release = release
        self.pending.append((release, packet))
        self.stats["bytes"] += len(packet)
        if self.timer is None:
            self.arm()

    def arm(self):
        self.timer = self.loop.call_at(self.pending[0][0], self.flush) if self.pending else None

    def flush(self):
        now = self.loop.time()
        while self.pending and self.pending[0][0] <= now:
            self.write(self.pending.popleft()[1])
        self.arm()

    def write(self, packet):
        try:
            os.write(self.out_fd, packet)
        except OSError:
            self.stats["dropped_link_down"] += 1  # The interface on the far side is down.
