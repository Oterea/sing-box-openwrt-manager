// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestManagerPairMetadata(t *testing.T) {
	const version = "2.2.9-r1"
	manager, luci := name+"-"+version, luciName+"-"+version
	remote := manager + " aarch64_generic [installed]\n" + luci + " noarch"
	for _, tc := range []struct{ data, arch string }{
		{remote, "aarch64_generic"}, {luci + "\n" + manager, ""},
	} {
		if p, err := parsePair(tc.data, tc.arch); err != nil || p != (pair{version, version}) {
			t.Fatalf("unexpected package metadata: %s, %v", p, err)
		}
	}
	for _, bad := range []string{
		manager + " aarch64_generic", luci + " noarch",
		strings.Replace(remote, "aarch64_generic", "x86_64", 1),
		strings.Replace(remote, "noarch", "aarch64_generic", 1),
		strings.Replace(remote, version, version+"/bad", 1),
		remote + "\n" + luciName + "-2.2.8-r1 noarch",
	} {
		if _, err := parsePair(bad, "aarch64_generic"); err == nil {
			t.Errorf("accepted invalid index entry: %q", bad)
		}
	}
}

func TestManagerPairRepair(t *testing.T) {
	const old, next = "2.2.7-r1", "2.2.8-r1"
	before, want := pair{old, old}, pair{next, next}
	partial := pair{next, old}
	failure := errors.New("interrupted installation")
	for _, tc := range []struct {
		label                string
		before, first, final pair
		installErr, queryErr error
		retry                string
		ok                   bool
	}{
		{"clean", before, want, want, nil, nil, "", true},
		{"repair-luci", before, partial, want, failure, nil, luciName, true},
		{"repair-manager", before, pair{old, next}, want, failure, nil, name, true},
		{"repair-failed", before, partial, partial, failure, nil, luciName, false},
		{"unchanged", before, before, before, nil, nil, "", false},
		{"already-partial", partial, want, want, nil, nil, "", true},
		{"postinstall-error", before, want, want, failure, nil, "", false},
		{"version-query-error", before, want, want, nil, failure, "", false},
	} {
		t.Run(tc.label, func(t *testing.T) {
			isolate(t)
			calls := 0
			run := func(stage string, args ...string) (string, error) {
				calls++
				expected := []string{"upgrade", name, luciName}
				if tc.before == partial {
					expected = []string{"upgrade", luciName}
				}
				if calls == 2 {
					expected = []string{"upgrade", tc.retry}
				}
				if stage != "install" || calls > 2 || !slices.Equal(args, expected) {
					t.Fatalf("unexpected invocation %s %v", stage, args)
				}
				if calls == 1 {
					return "", tc.installErr
				}
				return "", nil
			}
			read := func() (pair, error) {
				if calls == 1 {
					return tc.first, tc.queryErr
				}
				return tc.final, nil
			}
			p, err := installPair(tc.before, want, run, read)
			if (err == nil) != tc.ok || tc.ok && p != want || (calls == 2) != (tc.retry != "") {
				t.Fatalf("installed %s, err %v, %d attempts", p, err, calls)
			}
		})
	}
}

func TestManagerDownload(t *testing.T) {
	isolate(t)
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bundle.apk":
			if attempts.Add(1) == 1 {
				w.Header().Set("Content-Length", "32")
				io.WriteString(w, "interrupted")
				return
			}
			io.WriteString(w, "ok")
		case "/large":
			w.(http.Flusher).Flush()
			io.WriteString(w, strings.Repeat("a", 65))
		case "/redirect":
			http.Redirect(w, r, "/bundle.apk", http.StatusFound)
		case "/busy":
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			http.Error(w, "secret response body", http.StatusForbidden)
		}
	}))
	defer server.Close()
	path := tmp + "/bundle.apk"
	if err := downloadAsset(server.URL, path, "bundle.apk", "download", 64); err != nil || attempts.Load() != 2 || text(path) != "ok" {
		t.Fatalf("retry did not replace partial data: %v", err)
	}
	for route, expectedRetry := range map[string]bool{"/large": false, "/redirect": false, "/busy": true, "/denied": false} {
		retry, err := fetchAsset(server.URL+route, path, 64)
		if err == nil || retry != expectedRetry || strings.Contains(err.Error(), "secret") {
			t.Errorf("route %s retry=%v err=%v", route, retry, err)
		}
	}
	if attempts.Load() != 2 {
		t.Fatal("followed untrusted redirect")
	}
}

func isolateJournal(t *testing.T) {
	t.Helper()
	isolate(t)
	old := journal
	oldFailure := taskFailure.Swap(nil)
	t.Cleanup(func() { journal = old; taskFailure.Store(oldFailure) })
	journal.id = "ef58d35e-0243-42fa-b414-11b3339d79cb"
	journal.op = "manager-upgrade"
}

func TestManagerVerifyFailure(t *testing.T) {
	isolateJournal(t)
	job := task{dir: t.TempDir()}
	// The isolated OpenWrt workflow exercises real APK signatures. This stub
	// ensures a rejected signature, including stderr, reaches the journal.
	script := `#!/bin/sh
printf '%s\n' "$@"
echo 'untrusted signature' >&2
echo 'Authorization: Bearer PRIVATE' >&2
echo 'https://example.invalid/PRIVATE' >&2
exit 6
`
	if err := os.WriteFile(tmp+"/apk", []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", tmp)
	out, err := job.localAPK("verify", "verify", job.work("file.apk"))
	if err == nil || !strings.Contains(out, "--no-network") || !strings.Contains(out, job.work("repos")) || !strings.Contains(out, job.work("keys")) {
		t.Fatalf("isolation or error propagation failed: %q, %v", out, err)
	}
	var ev event
	if err := json.Unmarshal([]byte(text(tmp+"/last-error.json")), &ev); err != nil {
		t.Fatal(err)
	}
	if ev.Level != "ERROR" || ev.Stage != "verify" || ev.Job != journal.id || ev.Exit == nil || *ev.Exit != 6 || !strings.Contains(ev.Detail, "untrusted signature") {
		t.Fatal(ev)
	}
	for _, path := range []string{"app.log", "update.log", "last-error.json"} {
		if data := text(tmp + "/" + path); data == "" || strings.Contains(data, "PRIVATE") {
			t.Errorf("missing or unredacted %s", path)
		}
	}
}

func TestFinishUsesOwnFailure(t *testing.T) {
	isolateJournal(t)
	event{Level: "ERROR", Stage: "install", Message: "安装失败", Detail: "apk failure", Kind: "apk"}.save("update")
	put(t, tmp+"/last-error.json", `{"job":"other","stage":"other","detail":"other job"}`)
	finishJournal("更新失败", errors.New("更新失败"), time.Now())
	var ev event
	if json.Unmarshal([]byte(text(tmp+"/last-error.json")), &ev) != nil || ev.FailedStage != "install" || ev.Kind != "apk" || !strings.Contains(ev.Detail, "apk failure") {
		t.Fatal(ev)
	}
}

func TestNoSpuriousFailureHistory(t *testing.T) {
	isolateJournal(t)
	journal.op = "core-check"
	if err := os.WriteFile(tmp+"/apk", []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", tmp)
	if installedAPK() != "" || text(tmp+"/last-error.json") != "" {
		t.Fatal("missing core should not report a failed installation")
	}
	journal.op = "start"
	msg := "核心启动失败，服务未能恢复"
	finishJournal(msg, errors.New(msg), time.Now())
	if text(tmp+"/last-rollback.json") != "" || text(tmp+"/last-error.json") == "" {
		t.Fatal("first start failed without an attempted rollback")
	}
}

func TestJournalRotation(t *testing.T) {
	isolateJournal(t)
	journal.limit = 64 << 10
	notice("update", "DEBUG", "test", "disabled")
	if text(tmp+"/app.log") != "" {
		t.Fatal("debug enabled by default")
	}
	journal.debug = true
	notice("update", "DEBUG", "test", "enabled")
	if !strings.Contains(text(tmp+"/app.log"), "enabled") {
		t.Fatal("debug entry missing")
	}
	notice("update", "ERROR", "install", "remember failure")
	last := text(tmp + "/last-error.json")
	for i := 0; i < 150; i++ {
		notice("update", "INFO", "test", strings.Repeat("x", 1000))
	}
	for _, k := range []string{"app", "update"} {
		for _, suffix := range []string{".log", ".log.1"} {
			path := tmp + "/" + k + suffix
			st, err := os.Stat(path)
			if err != nil || st.Size() == 0 || st.Size() > logLimit(k, journal.limit) || st.Mode().Perm() != 0600 {
				t.Fatal(path, st, err)
			}
			for _, line := range strings.Split(text(path), "\n") {
				if !json.Valid([]byte(line)) {
					t.Fatalf("invalid JSON line in %s", path)
				}
			}
		}
	}
	path := tmp + "/core.log"
	put(t, path, "old-data")
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	rotate(path, 4)
	if _, err = f.WriteString("new"); err != nil {
		t.Fatal(err)
	}
	if text(path+".1") != "data" || text(path) != "new" {
		t.Fatal("lost output from open core descriptor")
	}
	sweep(options{"clear_cron": "* * * * *"}, time.Now())
	if last == "" || text(tmp+"/last-error.json") != last || text(tmp+"/update.log.1") != "" || text(tmp+"/update.log") != "" {
		t.Fatal("unexpected log cleanup")
	}
}

func TestDiagnosticJournalPrivacy(t *testing.T) {
	isolateJournal(t)
	exit := 4
	event{Level: "ERROR", Stage: "install", Message: "PRIVATE profile", Detail: "PRIVATE stderr", Exit: &exit, Kind: "apk"}.save("update")
	archive, err := diagnostic(config{})
	if err != nil {
		t.Fatal(err)
	}
	z, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	reader := tar.NewReader(z)
	found := false
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(reader)
		if err != nil || bytes.Contains(data, []byte("PRIVATE")) {
			t.Fatal("unsafe archive entry", header.Name, err)
		}
		if header.Name == "operations.json" {
			var report struct {
				Error event `json:"error"`
			}
			if err = json.Unmarshal(data, &report); err != nil || report.Error.Stage != "install" || report.Error.Exit == nil || *report.Error.Exit != exit {
				t.Fatal("missing failure metadata", err)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("missing operations.json")
	}
}
