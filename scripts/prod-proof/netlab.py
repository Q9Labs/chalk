#!/usr/bin/env python3
"""A shaped network for one browser, on a Linux host where the caller can sudo (an Instabox machine or a CI runner).

    sudo python3 scripts/prod-proof/netlab.py --browser <path> --host-ip <the host address to reach> [--seed 1] [--lab 0]

It makes network namespace chalk-netlab-<lab> with two uplinks, "wifi" and "cell", and prints one JSON line {"ready": true, "launcher":
<path>}: a launcher that starts the browser (Chromium, Firefox or WebKit) inside the namespace as the calling user. Labs 0 to 9 have their own namespace,
devices and addresses (10.<200+lab>.x), so several run side by side on one host. Commands arrive as JSON lines on stdin:

    {"profile": {"down": {...}, "up": {...}}}   shape each direction (fields below); an empty object is a clean link
    {"switch": true}                            the browser loses its address and route and moves to the other uplink (a network
                                                change); the uplink it left carries nothing until it comes back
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
import fcntl
import json
import os
import signal
import struct
import subprocess
import sys

from netlab_shape import MEDIA_PORT, Direction

TUNSETIFF = 0x400454CA
IFF_TUN, IFF_NO_PI = 0x0001, 0x1000
UPLINKS = {"wifi": 1, "cell": 2}
SHAPE_FIELDS = {"rate_kbps", "queue_ms", "delay_ms", "jitter_ms", "loss", "burst", "block_udp", "drop_all", "media_only"}


def sh(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True)


def open_tun(name):
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", name.encode(), IFF_TUN | IFF_NO_PI))
    return fd


class Netlab:
    def __init__(self, host_ip, seed, browser, lab):
        self.host_ip, self.seed, self.browser, self.lab = host_ip, seed, browser, lab
        self.ns, self.net = f"chalk-netlab-{lab}", f"10.{200 + lab}"
        self.fds = []
        self.directions = {}
        self.host_rules = []
        self.active, self.shape = "wifi", {}

    def setup(self, loop):
        self.teardown_stale()
        sh("ip", "netns", "add", self.ns)
        self.in_ns("ip", "link", "set", "lo", "up")
        for name, n in UPLINKS.items():
            host, guest = self.dev("h", n), self.dev("g", n)
            host_fd, guest_fd = open_tun(host), open_tun(guest)
            self.fds += [host_fd, guest_fd]
            sh("ip", "link", "set", guest, "netns", self.ns)
            sh("ip", "addr", "add", f"{self.net}.{n}.1", "peer", f"{self.net}.{n}.2", "dev", host)
            sh("ip", "link", "set", host, "up")
            # Replies leave from the address the browser dialled, as they would from a server's public address. A socket bound to
            # every address (the SFU's ICE port) otherwise answers from this uplink's own address, and ICE drops the answer.
            sh("ip", "route", "replace", f"{self.net}.{n}.2", "dev", host, "src", self.host_ip)
            for key in ("route_localnet", "rp_filter"):
                sh("sysctl", "-qw", f"net.ipv4.conf.{host}.{key}={1 if key == 'route_localnet' else 0}")
            up = Direction(loop, host_fd, self.seed * 10 + n)
            down = Direction(loop, guest_fd, self.seed * 10 + n + 5)
            self.directions[name] = {"up": up, "down": down}
            loop.add_reader(guest_fd, self.reader(guest_fd, up))
            loop.add_reader(host_fd, self.reader(host_fd, down))
        self.attach(1, "add")
        for key in ("all", "lo"):
            self.in_ns("sysctl", "-qw", f"net.ipv4.conf.{key}.route_localnet=1")
        self.in_ns("iptables", "-w", "-t", "nat", "-A", "OUTPUT", "-d", "127.0.0.1/32", "-j", "DNAT", "--to-destination", self.host_ip)
        self.in_ns("iptables", "-w", "-t", "nat", "-A", "POSTROUTING", "-o", f"{self.dev('g', '')}+", "-j", "MASQUERADE")
        sh("iptables", "-w", "-t", "nat", "-A", *self.host_rule())
        self.host_rules.append(self.host_rule())

    def dev(self, side, n):
        return f"nl{self.lab}{side}{n}"

    def in_ns(self, *args, check=True):
        return sh("ip", "netns", "exec", self.ns, *args, check=check)

    def attach(self, n, verb):
        """Gives the browser uplink n's address and makes it the default route."""
        guest = self.dev("g", n)
        self.in_ns("ip", "addr", "add", f"{self.net}.{n}.2", "peer", f"{self.net}.{n}.1", "dev", guest)
        self.in_ns("ip", "link", "set", guest, "up")
        self.in_ns("ip", "route", verb, "default", "dev", guest)

    def host_rule(self):
        """On the host, the browser's TCP to the host address goes to loopback, where the proof page and the stack listen."""
        return ["PREROUTING", "-i", f"{self.dev('h', '')}+", "-d", f"{self.host_ip}/32", "-p", "tcp", "!", "--dport", str(MEDIA_PORT), "-j", "DNAT", "--to-destination", "127.0.0.1"]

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
        path, sudoers = self.files()
        # Playwright talks to every engine over file descriptors 3 and 4, and sudo closes those unless sudoers allows -C.
        with open(sudoers, "w") as rules:
            rules.write("Defaults closefrom_override\n")
        os.chmod(sudoers, 0o440)
        with open(path, "w") as script:
            script.write(f'#!/bin/sh\nexec sudo -C 10 ip netns exec {self.ns} setpriv --reuid={uid} --regid={gid} --init-groups env HOME={home} {self.browser} "$@"\n')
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
        left = UPLINKS[self.active]
        self.active = "cell" if self.active == "wifi" else "wifi"
        self.profile(self.shape)
        self.in_ns("ip", "addr", "flush", "dev", self.dev("g", left))
        self.in_ns("ip", "link", "set", self.dev("g", left), "down")
        self.attach(UPLINKS[self.active], "replace")

    def stats(self):
        return {name: {side: dict(d.stats) for side, d in sides.items()} for name, sides in self.directions.items()}

    def files(self):
        return f"/tmp/chalk-netlab-{self.lab}-browser", f"/etc/sudoers.d/chalk-netlab-{self.lab}"

    def teardown_stale(self):
        sh("ip", "netns", "del", self.ns, check=False)
        while sh("iptables", "-w", "-t", "nat", "-D", *self.host_rule(), check=False).returncode == 0:
            pass

    def teardown(self):
        for fd in self.fds:
            os.close(fd)
        for rule in self.host_rules:
            sh("iptables", "-w", "-t", "nat", "-D", *rule, check=False)
        sh("ip", "netns", "del", self.ns, check=False)
        for path in self.files():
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
    parser.add_argument("--browser", required=True, help="the browser executable the launcher starts")
    parser.add_argument("--lab", type=int, default=0, choices=range(10), help="which of the side-by-side labs this is")
    options = parser.parse_args()
    if os.geteuid() != 0:
        sys.exit("netlab needs root: run it with sudo")
    lab = Netlab(options.host_ip, options.seed, options.browser, options.lab)
    try:
        asyncio.run(serve(lab))
    finally:
        lab.teardown()


if __name__ == "__main__":
    main()
