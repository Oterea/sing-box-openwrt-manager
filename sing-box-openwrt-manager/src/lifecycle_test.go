// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"strings"
	"testing"
	"time"
)

func TestLifecycleStatus(t *testing.T) {
	isolate(t)
	assert := func(want string) {
		t.Helper()
		if s := runtimeState(); s.State != want {
			t.Fatalf("want %s, got %+v", want, s)
		}
	}
	assert("stopped")
	l, err := lock("service", -1)
	if err != nil {
		t.Fatal(err)
	}
	phase("正在切换")
	assert("busy")
	l.Close() // Simulate interruption before finishPhase.
	assert("stopped")
	put(t, tmp+"/active", "file:ci")
	assert("failed")
	clearRuntime()
	assert("stopped")
	put(t, tmp+"/uncertain", "1")
	assert("failed")
	op, err := lock("operation", -1)
	if err != nil {
		t.Fatal(err)
	}
	defer op.Close()
	for _, name := range []string{"start", "restart", "reload", "core-install"} {
		if _, err := run(name, ""); err == nil || !strings.Contains(err.Error(), "已有启停") {
			t.Fatalf("overlapping %s: %v", name, err)
		}
	}
}

func TestCoreGeneration(t *testing.T) {
	isolate(t)
	p := process{42, "1"}
	old := coreGeneration(p)
	if old == coreGeneration(process{42, "2"}) || old == coreGeneration(process{}) {
		t.Fatal("PID reuse")
	}
	for _, key := range []string{"revision", "stopped", "uncertain"} {
		put(t, tmp+"/"+key, "changed")
		next := coreGeneration(p)
		if old == next {
			t.Fatal(key)
		}
		old = next
	}
}

func TestReadinessBoundaries(t *testing.T) {
	const ms = time.Millisecond
	p := process{42, "1"}
	for _, tc := range []struct {
		name               string
		hot                bool
		appear, exit, want time.Duration
		ok                 bool
	}{
		{"reload", true, 0, 0, 300 * ms, true},
		{"delayed", false, 1300 * ms, 0, 2200 * ms, true},
		{"no process", false, 5000 * ms, 0, 4000 * ms, false},
		{"late crash", false, 0, 800 * ms, 800 * ms, false},
		{"start", false, 0, 0, 900 * ms, true},
		{"reload crash", true, 0, 200 * ms, 300 * ms, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var now time.Duration
			var expected process
			if tc.hot {
				expected = p
			}
			got, err := waitReady(expected, func() process {
				if now < tc.appear || tc.exit > 0 && now >= tc.exit {
					return process{}
				}
				return p
			}, func() time.Duration { return now }, func(d time.Duration) { now += d })
			if tc.ok && got != p || (err == nil) != tc.ok || now < tc.want || now > tc.want+250*ms {
				t.Fatalf("%v %v", now, err)
			}
		})
	}
}

func TestReplacedProcess(t *testing.T) {
	for _, replacement := range []process{{42, "2"}, {43, "1"}} {
		var now time.Duration
		_, err := waitReady(process{}, func() process {
			if now >= 150*time.Millisecond {
				return replacement
			}
			return process{42, "1"}
		}, func() time.Duration { return now }, func(d time.Duration) { now += d })
		if err == nil {
			t.Fatalf("accepted replacement %+v", replacement)
		}
	}
}

func TestProcessOnlyReadiness(t *testing.T) {
	isolate(t)
	// The manager must not need access to the core's network namespace.
	checked, err := inspect([]byte(`{"inbounds":[
 {"type":"ebpf","shared":{"enabled":true,"interface":["br-lan"]}},
 {"type":"tun","interface_name":"tun0"},
 {"type":"mixed","listen_port":7890},
 {"type":"tproxy","network":"udp","listen_port":8000}
 ]}`), "transparent")
	if err != nil {
		t.Fatal(err)
	}
	var now time.Duration
	p, err := waitReady(process{}, func() process { return process{42, "1"} }, func() time.Duration { return now }, func(d time.Duration) { now += d })
	if err != nil || now != 900*time.Millisecond {
		t.Fatalf("startup %v: %v", now, err)
	}
	put(t, tmp+"/uncertain", "1")
	if msg := (task{dir: t.TempDir()}).recordState("file:demo", "", nil, true, checked, p); msg != "" {
		t.Fatal(msg)
	}
	if got := text(tmp + "/health.json"); got != `{"Instance":"42/1"}` {
		t.Fatal(got)
	}
}
