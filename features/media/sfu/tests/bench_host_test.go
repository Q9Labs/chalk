package tests

// What the forwarding bench reads from its Linux host: free ports, a process's CPU, CPU lists
// and the node's CPU profile.

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// freePort returns a port the kernel just had free on loopback.
func freePort(t *testing.T, network string) int {
	t.Helper()
	if network == "udp4" {
		conn, err := net.ListenPacket(network, "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		return conn.LocalAddr().(*net.UDPAddr).Port
	}
	listener, err := net.Listen(network, "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port
}

// profile writes a CPU profile of the node for the duration.
func (n *benchNode) profile(path string, duration time.Duration) error {
	response, err := n.svc.client.Get(fmt.Sprintf("%s/debug/pprof/profile?seconds=%d", n.svc.baseURL, int(duration.Seconds())))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return fmt.Errorf("profile: %s", response.Status)
	}
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	if _, err := io.Copy(file, response.Body); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

// processCPU reads a Linux process's user and system CPU seconds and its resident memory.
func processCPU(t *testing.T, pid int) (seconds, rssMiB float64) {
	t.Helper()
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		t.Fatalf("the bench reads the node's CPU from /proc, which this host lacks: %v", err)
	}
	// The command name may hold spaces, so fields count from its closing parenthesis.
	fields := strings.Fields(string(raw[strings.LastIndexByte(string(raw), ')')+2:]))
	user, _ := strconv.ParseFloat(fields[11], 64)
	system, _ := strconv.ParseFloat(fields[12], 64)
	pages, _ := strconv.ParseFloat(fields[21], 64)
	const ticks = 100 // USER_HZ on every Linux the bench runs on
	return (user + system) / ticks, pages * float64(os.Getpagesize()) / (1 << 20)
}

// cpuCount counts the CPUs in a taskset list such as "0-3,6".
func cpuCount(list string) int {
	count := 0
	for part := range strings.SplitSeq(list, ",") {
		low, high, ranged := strings.Cut(part, "-")
		first, err := strconv.Atoi(low)
		if err != nil {
			continue
		}
		last := first
		if ranged {
			if last, err = strconv.Atoi(high); err != nil {
				continue
			}
		}
		count += last - first + 1
	}
	return count
}

// readCPUList is the CPUs the load generator may run on, for the log line that records the split.
func readCPUList() string {
	file, err := os.Open("/proc/self/status")
	if err != nil {
		return ""
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		if value, ok := strings.CutPrefix(scanner.Text(), "Cpus_allowed_list:"); ok {
			return strings.TrimSpace(value)
		}
	}
	return ""
}
