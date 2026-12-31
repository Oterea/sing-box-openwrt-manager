// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"os"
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
		hot, fast          bool
		appear, exit, want time.Duration
		ok                 bool
	}{
		{"reload", true, true, 0, 0, 300 * ms, true},
		{"delayed", false, true, 1300 * ms, 0, 2200 * ms, true},
		{"no process", false, true, 5000 * ms, 0, 4000 * ms, false},
		{"late crash", false, true, 0, 800 * ms, 800 * ms, false},
		{"PID only crash", false, false, 0, 4500 * ms, 4500 * ms, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var now time.Duration
			var expected process
			if tc.hot {
				expected = p
			}
			err := waitReady(expected, tc.fast, func() process {
				if now < tc.appear || tc.exit > 0 && now >= tc.exit {
					return process{}
				}
				return p
			}, func(process) error { return nil }, func() time.Duration { return now }, func(d time.Duration) { now += d })
			if (err == nil) != tc.ok || now < tc.want || now > tc.want+250*ms {
				t.Fatalf("%v %v", now, err)
			}
		})
	}
}

func TestUDPReadiness(t *testing.T) {
	d := t.TempDir()
	q, err := inspect([]byte(`{"inbounds":[{"type":"tproxy","network":"udp","listen_port":8000}]}`), "basic")
	if err != nil || !q.UDP[8000] || len(q.Ports) != 0 {
		t.Fatal(q, err)
	}
	if err = os.Mkdir(d+"/fd", 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink("socket:[55]", d+"/fd/4"); err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"01 0 0 0 0 0 55", "07 0 0 0 0 0 56", "07 0 0 0 0 0 55"} {
		put(t, d+"/net/udp6", "1: 00000000:1F40 remote "+v)
		err = q.probe(d, d, nil)
		if (err == nil) != (v == "07 0 0 0 0 0 55") {
			t.Fatal(v, err)
		}
	}
	if err = q.probe(d, d, map[string]bool{"socket:[55]": true}); err == nil || !strings.Contains(err.Error(), "UDP 8000") {
		t.Fatal(err)
	}
}
