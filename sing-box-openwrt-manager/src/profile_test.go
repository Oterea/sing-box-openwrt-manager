// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"os"
	"testing"
)

func TestProfileConflicts(t *testing.T) {
	isolate(t)
	path := base + "/profiles/demo.json"
	save := func(data, revision string) error {
		t.Helper()
		put(t, tmp+"/upload.demo.test", data)
		return saveProfile("demo", "test", revision)
	}
	if err := save(`{"value":1}`, "new"); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	revision := profileRevision(st)
	if err := save(`{"value":2}`, revision); err != nil {
		t.Fatal(err)
	}
	for _, stale := range []string{revision, "new", ""} {
		if save(`{"value":3}`, stale) == nil || text(path) != `{"value":2}` {
			t.Fatal("conflicting save replaced latest revision", stale)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if save(`{"value":4}`, revision) == nil {
		t.Fatal("stale edit restored a deleted profile")
	}
}

func TestConcurrentProfileCreates(t *testing.T) {
	isolate(t)
	results := make(chan error, 2)
	for _, token := range []string{"first", "second"} {
		put(t, tmp+"/upload.demo."+token, "{}")
		go func() { results <- saveProfile("demo", token, "new") }()
	}
	a, b := <-results, <-results
	if (a == nil) == (b == nil) || text(base+"/profiles/demo.json") != "{}" {
		t.Fatal("exactly one create should succeed", a, b)
	}
}
