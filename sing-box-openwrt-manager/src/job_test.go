// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func TestWorkerIdentity(t *testing.T) {
	// Linux /proc/<pid>/stat field 22 is the birth time in clock ticks.
	stat := "567 (worker ) name) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 123456 23"
	if workerStart(stat) != "123456" {
		t.Fatal("wrong worker birth time")
	}
	for _, invalid := range []string{"", "567 (worker) R", strings.Replace(stat, " S ", " Z ", 1), strings.Replace(stat, " S ", " X ", 1)} {
		if workerStart(invalid) != "" {
			t.Fatalf("accepted absent or dead worker %q", invalid)
		}
	}
}

func TestProgressSurvivesCleanup(t *testing.T) {
	isolateJournal(t)
	journal.background = true
	path := tmp + "/job." + journal.id
	progress("install", "正在离线安装管理器")
	data := text(path)
	if !strings.HasPrefix(data, "running\n正在离线安装管理器") {
		t.Fatal(data)
	}
	start := workerStart(text("/proc/self/stat"))
	if start == "" {
		t.Skip("requires Linux procfs")
	}
	if data != fmt.Sprintf("running\n正在离线安装管理器\n%d\n%s", os.Getpid(), start) || !runningJobAlive(path) {
		t.Fatalf("missing worker identity: %q", data)
	}
	now := time.Now().Add(2 * time.Hour)
	sweep(options{}, now)
	if text(path) != data {
		t.Fatal("expired a live task")
	}
	put(t, path, data+"0")
	sweep(options{}, now)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("retained result from a reused PID")
	}
}

func TestLegacyProgressExpires(t *testing.T) {
	isolateJournal(t)
	path := tmp + "/job.legacy"
	put(t, path, "running\nprogress")
	sweep(options{}, time.Now().Add(30*time.Minute))
	if text(path) == "" {
		t.Fatal("expired a recent legacy job during upgrade")
	}
	sweep(options{}, time.Now().Add(2*time.Hour))
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("kept legacy progress indefinitely")
	}
}

func captureJobLogger(t *testing.T) {
	t.Helper()
	t.Setenv("PATH", tmp)
	if err := os.WriteFile(tmp+"/logger", []byte("#!/bin/sh\necho \"$*\" >>\"$0.log\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
}

func TestJobResultWriteFailure(t *testing.T) {
	isolateJournal(t)
	captureJobLogger(t)
	saveJobResult(journal.id, 0, "ok\nresult")
	if text(tmp+"/job."+journal.id) != "0\nok result" {
		t.Fatal("wrong job result")
	}
	notice("update", "ERROR", "install", "original failure")
	last := text(tmp + "/last-error.json")
	put(t, tmp+"/job.PRIVATE/block", "blocked")
	saveJobResult("PRIVATE", 1, "private result PRIVATE")
	for _, path := range []string{"app.log", "update.log", "logger.log"} {
		log := text(tmp + "/" + path)
		if !strings.Contains(log, "job-status") || strings.Contains(log, "PRIVATE") {
			t.Fatalf("missing or unsafe warning in %s: %s", path, log)
		}
	}
	if last == "" || text(tmp+"/last-error.json") != last {
		t.Fatal("job result warning replaced the original error")
	}
}

type statusTestTransport string

func (payload statusTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	code, data := http.StatusOK, string(payload)
	if req.URL.Path == "/failed" {
		code, data = http.StatusForbidden, "PRIVATE"
	}
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(data))}, nil
}

func TestSubscriptionStatusWriteFailure(t *testing.T) {
	const body = `{"inbounds":[{"type":"tun"}]}`
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	http.DefaultTransport = statusTestTransport(body)
	for _, outcome := range []string{"ok", "failed"} {
		t.Run(outcome, func(t *testing.T) {
			isolateJournal(t)
			captureJobLogger(t)
			journal.op = "refresh"
			core = tmp + "/sing-box"
			if err := os.WriteFile(core, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
				t.Fatal(err)
			}
			sub := options{"url": "https://example.invalid/" + outcome + "?token=PRIVATE", "label": "demo"}
			job := task{dir: t.TempDir(), c: config{Main: options{}, Subs: map[string]options{"demo": sub}}}
			conf, _ := json.Marshal(job.c)
			if err := os.WriteFile(tmp+"/ucode", []byte("#!/bin/sh\necho '"+string(conf)+"'\n"), 0700); err != nil {
				t.Fatal(err)
			}
			put(t, tmp+"/sub.demo/block", "blocked")
			msg, err := job.tasks("refresh", "demo")
			if outcome == "ok" {
				cache := base + "/subscriptions/demo." + source(sub) + ".json"
				if err != nil || !strings.Contains(msg, subscriptionStatusWarning) || text(cache) != body || text(tmp+"/last-error.json") != "" {
					t.Fatalf("successful refresh lost or reported as failed: %q %v", msg, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "HTTP 403") || !strings.Contains(err.Error(), subscriptionStatusWarning) || !strings.Contains(text(tmp+"/last-error.json"), "HTTP 403") {
				t.Fatalf("original failure or status warning missing: %v", err)
			}
			for _, path := range []string{"app.log", "subscription.log", "logger.log"} {
				log := text(tmp + "/" + path)
				if !strings.Contains(log, "subscription-status") || !strings.Contains(log, "subscription-progress") || strings.Contains(log, "PRIVATE") {
					t.Fatalf("missing or unsafe warning in %s: %s", path, log)
				}
			}
		})
	}
}
