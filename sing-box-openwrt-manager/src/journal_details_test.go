// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func loggedEvents(t *testing.T, path string) []event {
	t.Helper()
	var events []event
	for _, line := range strings.Split(text(tmp+"/"+path), "\n") {
		var ev event
		if strings.Contains(line, "PRIVATE") || json.Unmarshal([]byte(line), &ev) != nil {
			t.Fatalf("unsafe or invalid event in %s: %q", path, line)
		}
		events = append(events, ev)
	}
	return events
}

func TestSubscriptionJournalStages(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/PRIVATE" {
			http.Error(w, "PRIVATE", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte("PRIVATE"))
	}))
	defer server.Close()
	for _, filter := range []string{"first", "second", ""} {
		t.Run("filter_"+filter, func(t *testing.T) {
			isolateJournal(t)
			journal.op = "refresh"
			job := task{dir: t.TempDir(), c: config{Subs: map[string]options{
				"first":  {"url": server.URL + "/PRIVATE", "label": "one", "retries": "0"},
				"second": {"url": server.URL + "/invalid", "label": "two"},
			}}}
			_, err := job.tasks("refresh", filter)
			if err == nil {
				t.Fatal("expected refresh to fail")
			}
			finishJournal(err.Error(), err, time.Now())
			for _, path := range []string{"app.log", "subscription.log"} {
				counts := map[string]int{}
				for _, ev := range loggedEvents(t, path) {
					if ev.Level != "ERROR" {
						continue
					}
					counts[ev.Stage]++
					switch ev.Stage {
					case "下载订阅":
						if !strings.HasPrefix(ev.Message, "one · 更新失败") || !strings.Contains(ev.Detail, "HTTP 500") {
							t.Fatal(ev)
						}
					case "校验配置":
						if !strings.HasPrefix(ev.Message, "two · 更新失败") || !strings.Contains(ev.Detail, "JSON") {
							t.Fatal(ev)
						}
					case "result":
						if filter != "" || ev.Kind != "batch" || ev.FailedStage != "" || ev.Detail != "" || ev.Message != "已更新 0 个订阅，失败 2 个" {
							t.Fatal(ev)
						}
					default:
						t.Fatal(ev)
					}
				}
				if filter != "first" && counts["校验配置"] != 1 || filter != "second" && counts["下载订阅"] != 1 {
					t.Fatal(counts)
				}
			}
			for _, path := range []string{"last-error.json", "last-result-refresh.json"} {
				ev := loggedEvents(t, path)[0]
				want := map[string]string{"first": "下载订阅", "second": "校验配置", "": ""}[filter]
				if ev.FailedStage != want || filter == "" && (ev.Kind != "batch" || ev.Detail != "") {
					t.Fatal(ev)
				}
			}
		})
	}
}

func TestUpgradeCheckJournal(t *testing.T) {
	isolateJournal(t)
	journal.op = "core-install"
	job := task{dir: t.TempDir()}
	core = tmp + "/sing-box"
	script := `#!/bin/sh
echo 'unknown field PRIVATE at line 12, column 8 https://example.invalid/PRIVATE token=PRIVATE' >&2
exit 3
`
	if err := os.WriteFile(core, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	file := base + "/run/config.json"
	err := job.checkConfig(ctx, file, "core-validate")
	if err == nil || !strings.Contains(err.Error(), "新核心配置检查") {
		t.Fatal(err)
	}
	previous := text(tmp + "/failure.log")
	if previous == "" || strings.Contains(previous, "PRIVATE") || !strings.Contains(previous, "新核心配置检查") || !strings.Contains(previous, "line 12, column 8") {
		t.Fatal(previous)
	}
	if err := os.WriteFile(core, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := job.checkConfig(ctx, file, "rollback-validate"); err != nil {
		t.Fatal(err)
	}
	if previous != text(tmp+"/failure.log") || !strings.Contains(text(tmp+"/check.log"), "回滚核心配置检查通过") {
		t.Fatal("successful rollback erased failed check")
	}
	finishJournal(err.Error(), err, time.Now())
	for _, path := range []string{"app.log", "update.log", "last-error.json"} {
		events := loggedEvents(t, path)
		ev := events[len(events)-1]
		if ev.FailedStage != "core-validate" || ev.Kind != "validation" || ev.Exit == nil || *ev.Exit != 3 || !strings.Contains(ev.Detail, "不支持的配置字段") {
			t.Fatal(ev)
		}
	}
}

func TestRollbackCheckFailureKinds(t *testing.T) {
	isolateJournal(t)
	journal.op = "core-install"
	job := task{dir: t.TempDir()}
	for _, kind := range []string{"execution", "timeout", "validation"} {
		ctx := context.Background()
		core = tmp + "/sing-box"
		if err := os.WriteFile(core, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
			t.Fatal(err)
		}
		switch kind {
		case "execution":
			core = tmp + "/missing"
		case "timeout":
			var cancel context.CancelFunc
			ctx, cancel = context.WithDeadline(ctx, time.Now().Add(-time.Second))
			cancel()
		}
		if err := job.checkConfig(ctx, "config.json", "rollback-validate"); err == nil || !strings.Contains(err.Error(), "回滚核心配置检查") {
			t.Fatal(err)
		}
		ev := loggedEvents(t, "last-error.json")[0]
		if ev.Stage != "rollback-validate" || ev.Kind != kind || !strings.Contains(text(tmp+"/failure.log"), "回滚核心配置检查") {
			t.Fatal(ev)
		}
	}
}

func TestCheckOutputBounded(t *testing.T) {
	var out checkOutput
	part := []byte(strings.Repeat("a", 32769))
	for range 3 {
		if n, err := out.Write(part); n != len(part) || err != nil {
			t.Fatal("unexpected short write", n, err)
		}
	}
	if len(out) != checkOutputLimit {
		t.Fatal(len(out))
	}
	_, _ = out.Write([]byte("token=" + strings.Repeat("x", checkOutputLimit) + "PRIVATE\nfatal: duplicate tag\n"))
	if got := out.sanitized(); got != "fatal: duplicate tag" {
		t.Fatal("truncated secret exposed or last line dropped")
	}
}
