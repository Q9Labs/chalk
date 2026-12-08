#!/usr/bin/env python3
"""A shaped network for one browser, on a Linux host where the caller can sudo (an Instabox machine or a CI runner).

    sudo python3 scripts/prod-proof/netlab.py --chromium <path> --host-ip <the host address to reach> [--seed 1]

It makes network namespace chalk-netlab with two uplinks, "wifi" and "cell", and prints one JSON line {"ready": true, "launcher":
<path>}: a Chromium launcher that starts the browser inside the namespace as the calling user. Commands arrive as JSON lines on stdin:

    {"profile": {"down": {...}, "up": {...}}}   shape each direction (fields below); an empty object is a clean link
    {"switch": true}                            the browser loses its wifi address and route and moves to cell (a network change)
    {"stats": true}                             print the packets each direction carried and dropped, by reason

A direction takes rate_kbps and queue_ms (a drop-tail queue drained at that rate), delay_ms and jitter_ms (jitter never reorders),
loss (random, 0 to 1), burst {"p", "r"} (Gilbert-Elliott: p enters a burst, r leaves it, every packet in a burst is lost, so the mean
burst is 1/r packets and the mean loss p/(p+r)), block_udp and drop_all. With media_only the shape applies only to the SFU's ICE
port, as when the SFU is far away and the API near. Loss uses a seeded generator per direction, so the same seed
drops the same packet positions on every run.

Each uplink is a pair of TUN devices that this process joins: the browser's packets leave the namespace through one, this process
shapes them and writes them into the other, on the host. It is netem in user space, because the hosts we run on (Instabox) have no
sch_netem, and seeded loss makes a before/after comparison fairer than the kernel's. Inside the namespace, 127.0.0.1 is sent to the
host, so a page the browser loads from the host's loopback works unchanged. Closing stdin or a signal removes everything.
"""

import argparse
import asyncio
import collections
import fcntl
import json
import os
import random
import signal
import struct
import subprocess
import sys

NS = "chalk-netlab"
TUNSETIFF = 0x400454CA
IFF_TUN, IFF_NO_PI = 0x0001, 0x1000
UPLINKS = {"wifi": 1, "cell": 2}
SHAPE_FIELDS = {"rate_kbps", "queue_ms", "delay_ms", "jitter_ms", "loss", "burst", "block_udp", "drop_all", "media_only"}
MEDIA_PORT = 50000  # The SFU's ICE port, on TCP as well: never moved to the host's loopback.


def sh(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True)


def in_ns(*args, check=True):
    return sh("ip", "netns", "exec", NS, *args, check=check)


def is_media(packet):
    """An IPv4 UDP or TCP packet to or from the SFU's ICE port."""
    if len(packet) < 20 or packet[0] >> 4 != 4 or packet[9] not in (6, 17):
        return False
    header = (packet[0] & 0x0F) * 4
    source, destination = struct.unpack_from("!HH", packet, header) if len(packet) >= header + 4 else (0, 0)
    return MEDIA_PORT in (source, destination)


def open_tun(name):
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", name.encode(), IFF_TUN | IFF_NO_PI))
    return fd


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


class Netlab:
    def __init__(self, host_ip, seed, chromium):
        self.host_ip, self.seed, self.chromium = host_ip, seed, chromium
        self.fds = []
        self.directions = {}
        self.host_rules = []
        self.active, self.shape = "wifi", {}

    def setup(self, loop):
        self.teardown_stale()
        sh("ip", "netns", "add", NS)
        in_ns("ip", "link", "set", "lo", "up")
        for name, n in UPLINKS.items():
            host, guest = f"nlh{n}", f"nlg{n}"
            host_fd, guest_fd = open_tun(host), open_tun(guest)
            self.fds += [host_fd, guest_fd]
            sh("ip", "link", "set", guest, "netns", NS)
            sh("ip", "addr", "add", f"10.200.{n}.1", "peer", f"10.200.{n}.2", "dev", host)
            sh("ip", "link", "set", host, "up")
            # Replies leave from the address the browser dialled, as they would from a server's public address. A socket bound to
            # every address (the SFU's ICE port) otherwise answers from this uplink's own address, and ICE drops the answer.
            sh("ip", "route", "replace", f"10.200.{n}.2", "dev", host, "src", self.host_ip)
            for key in ("route_localnet", "rp_filter"):
                sh("sysctl", "-qw", f"net.ipv4.conf.{host}.{key}={1 if key == 'route_localnet' else 0}")
            up = Direction(loop, host_fd, self.seed * 10 + n)
            down = Direction(loop, guest_fd, self.seed * 10 + n + 5)
            self.directions[name] = {"up": up, "down": down}
            loop.add_reader(guest_fd, self.reader(guest_fd, up))
            loop.add_reader(host_fd, self.reader(host_fd, down))
        in_ns("ip", "addr", "add", "10.200.1.2", "peer", "10.200.1.1", "dev", "nlg1")
        in_ns("ip", "link", "set", "nlg1", "up")
        in_ns("ip", "route", "add", "default", "dev", "nlg1")
        for key in ("all", "lo"):
            in_ns("sysctl", "-qw", f"net.ipv4.conf.{key}.route_localnet=1")
        in_ns("iptables", "-t", "nat", "-A", "OUTPUT", "-d", "127.0.0.1/32", "-j", "DNAT", "--to-destination", self.host_ip)
        in_ns("iptables", "-t", "nat", "-A", "POSTROUTING", "-o", "nlg+", "-j", "MASQUERADE")
        sh("iptables", "-t", "nat", "-A", *self.host_rule())
        self.host_rules.append(self.host_rule())

    def host_rule(self):
        """On the host, the browser's TCP to the host address goes to loopback, where the proof page and the stack listen."""
        return ["PREROUTING", "-i", "nlh+", "-d", f"{self.host_ip}/32", "-p", "tcp", "!", "--dport", str(MEDIA_PORT), "-j", "DNAT", "--to-destination", "127.0.0.1"]

    def reader(self, fd, direction):
        def read():
            while True:
                try:
                    packet = os.read(fd, 65535)
                except OSError:  # Nothing left to read (BlockingIOError), or the device went away.
                    return
                direction.push(packet)

        return read

    def launcher(self):
        uid, gid = os.environ.get("SUDO_UID", "0"), os.environ.get("SUDO_GID", "0")
        home = os.path.expanduser(f"~{os.environ.get('SUDO_USER', 'root')}")
        path = "/tmp/chalk-netlab-chromium"
        # Playwright talks to Chromium over file descriptors 3 and 4, and sudo closes those unless sudoers allows -C.
        with open("/etc/sudoers.d/chalk-netlab", "w") as sudoers:
            sudoers.write("Defaults closefrom_override\n")
        os.chmod("/etc/sudoers.d/chalk-netlab", 0o440)
        with open(path, "w") as script:
            script.write(f'#!/bin/sh\nexec sudo -C 10 ip netns exec {NS} setpriv --reuid={uid} --regid={gid} --init-groups env HOME={home} {self.chromium} "$@"\n')
        os.chmod(path, 0o755)
        return path

    def profile(self, profile):
        unknown = {key for side in profile.values() for key in (side or {})} - SHAPE_FIELDS
        if set(profile) - {"up", "down"} or unknown:
            raise ValueError(f"unknown shape fields: {sorted(set(profile) - {'up', 'down'} | unknown)}")
        self.shape = profile
        for name, directions in self.directions.items():
            for side in ("up", "down"):
                # The uplink the browser left is gone for good: nothing crosses it, whatever the shape.
                directions[side].shape = dict(profile.get(side) or {}) if name == self.active else {"gone": True}

    def switch(self):
        self.active = "cell"
        self.profile(self.shape)
        in_ns("ip", "addr", "flush", "dev", "nlg1")
        in_ns("ip", "link", "set", "nlg1", "down")
        in_ns("ip", "addr", "add", "10.200.2.2", "peer", "10.200.2.1", "dev", "nlg2")
        in_ns("ip", "link", "set", "nlg2", "up")
        in_ns("ip", "route", "replace", "default", "dev", "nlg2")

    def stats(self):
        return {name: {side: dict(d.stats) for side, d in sides.items()} for name, sides in self.directions.items()}

    def teardown_stale(self):
        sh("ip", "netns", "del", NS, check=False)
        while sh("iptables", "-t", "nat", "-D", *self.host_rule(), check=False).returncode == 0:
            pass

    def teardown(self):
        for fd in self.fds:
            os.close(fd)
        for rule in self.host_rules:
            sh("iptables", "-t", "nat", "-D", *rule, check=False)
        sh("ip", "netns", "del", NS, check=False)
        for path in ("/etc/sudoers.d/chalk-netlab", "/tmp/chalk-netlab-chromium"):
            if os.path.exists(path):
                os.remove(path)


def emit(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


async def serve(lab):
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    lab.setup(loop)
    emit({"ready": True, "launcher": lab.launcher()})

    async def commands():
        while line := await reader.readline():
            try:
                command = json.loads(line)
                if "profile" in command:
                    lab.profile(command["profile"])
                if command.get("switch"):
                    lab.switch()
                emit({"ok": True, "stats": lab.stats()} if command.get("stats") else {"ok": True})
            except (ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
                emit({"ok": False, "error": str(error)})
        stop.set()

    task = asyncio.create_task(commands())
    await stop.wait()
    task.cancel()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host-ip", required=True, help="the host address the browser reaches: where 127.0.0.1 goes, and the source of replies")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--chromium", required=True, help="the Chromium executable the launcher starts")
    options = parser.parse_args()
    if os.geteuid() != 0:
        sys.exit("netlab needs root: run it with sudo")
    lab = Netlab(options.host_ip, options.seed, options.chromium)
    try:
        asyncio.run(serve(lab))
    finally:
        lab.teardown()


if __name__ == "__main__":
    main()
