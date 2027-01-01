// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestReconnectUsesJobLog(t *testing.T) {
	isolateJournal(t)
	for _, op := range []string{"restart", "refresh", "core-install"} {
		if !clientEvent("reconnect", "test-"+op, op) {
			t.Fatal(op)
		}
	}
	// The application timeline includes every job, the other logs only their own.
	for path, want := range map[string][]string{
		"app.log":          {"test-restart", "test-refresh", "test-core-install"},
		"subscription.log": {"test-refresh"},
		"update.log":       {"test-core-install"},
	} {
		events := loggedEvents(t, path)
		if len(events) != len(want) {
			t.Fatalf("%s: %+v", path, events)
		}
		for i, job := range want {
			if events[i].Job != job || events[i].Stage != "rpc" {
				t.Fatalf("%s: %+v", path, events[i])
			}
		}
	}
}

func TestCheckLogFailureKeepsVerdict(t *testing.T) {
	isolateJournal(t)
	captureJobLogger(t)
	journal.op = "check"
	core = tmp + "/sing-box"
	put(t, tmp+"/check.log/block", "")
	job := task{dir: t.TempDir()}
	for _, code := range []string{"0", "3"} {
		if err := os.WriteFile(core, []byte("#!/bin/sh\necho checking\nexit "+code+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
		err := job.checkConfig(context.Background(), "test.json", "")
		if (err == nil) != (code == "0") {
			t.Fatalf("exit %s: %v", code, err)
		}
	}
	warnings := loggedEvents(t, "app.log")
	if len(warnings) != 2 || warnings[0].Level != "WARN" || warnings[0].Stage != "check-status" || taskFailure.Load() != nil || !strings.Contains(text(tmp+"/failure.log"), "checking") {
		t.Fatalf("check status: %+v", warnings)
	}
}

func TestUpgradeCheckPreservesSafeTail(t *testing.T) {
	isolateJournal(t)
	journal.op = "core-install"
	core = tmp + "/sing-box"
	script := "#!/bin/sh\nprintf '%065537d\\n' 1\necho 'FATAL Outbound not found: PRIVATE line 12, column 8' >&2\nexit 3\n"
	if err := os.WriteFile(core, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	job := task{dir: t.TempDir()}
	for _, stage := range []string{"core-validate", "rollback-validate"} {
		if job.checkConfig(context.Background(), "test.json", stage) == nil {
			t.Fatal("ignored rejection")
		}
		detail := text(tmp + "/failure.log")
		if !strings.Contains(detail, "找不到引用的出站") || !strings.Contains(detail, "line 12, column 8") || strings.Contains(detail, "PRIVATE") {
			t.Fatalf("%s: %s", stage, detail)
		}
	}
	loggedEvents(t, "update.log")
}

func TestOptionalPackageFailureIsWarning(t *testing.T) {
	isolateJournal(t)
	captureJobLogger(t)
	journal.op = "core-install"
	if err := os.WriteFile(tmp+"/apk", []byte("#!/bin/sh\necho 'previous feed failed' >&2\nexit 99\n"), 0700); err != nil {
		t.Fatal(err)
	}
	job := task{dir: t.TempDir()}
	s := feedState{Origin: "stable", Channel: "beta", Installed: "1.0", Arch: "aarch64_generic", URL: feedBase + "beta/direct/aarch64_generic/packages.adb"}
	if job.previousPackage(s, "") != "" || text(tmp+"/last-error.json") != "" {
		t.Fatal("optional backup became a fatal error")
	}
	warnings := loggedEvents(t, "update.log")
	ev := warnings[len(warnings)-1]
	if ev.Level != "WARN" || ev.Exit == nil || *ev.Exit != 99 {
		t.Fatalf("missing backup warning: %+v", ev)
	}
	err := errors.New("已有其他 sing-box 进程")
	finishJournal(err.Error(), err, time.Now())
	last := loggedEvents(t, "last-error.json")[0]
	if last.Message != err.Error() || last.FailedStage != "" || last.Exit != nil || last.Detail != "" {
		t.Fatalf("unrelated failure inherited APK details: %+v", last)
	}
	if job.queryFeed(&s, coreAPK) == nil || loggedEvents(t, "last-error.json")[0].Exit == nil {
		t.Fatal("required feed failure was ignored")
	}
}

func TestSubscriptionDiagnostics(t *testing.T) {
	isolateJournal(t)
	journal.op = "refresh"
	ev := event{Level: "ERROR", Kind: "subscription", Stage: "下载订阅", Message: "timeout · 更新失败，下载失败，HTTP 403", Detail: "单次超时  30 秒\n第 1 次 下载失败，HTTP 403"}
	ev.save("subscription")
	path := tmp + "/subscription.log"
	if counts := events(path); counts["timeouts"] != 0 || counts["errors"] != 1 {
		t.Fatal(counts)
	}
	ev.Message = "demo · 更新失败，订阅下载超时"
	ev.save("subscription")
	event{Level: "WARN", Stage: "retry", Message: "订阅下载重试", Detail: "订阅下载超时"}.save("subscription")
	if counts := events(path); counts["timeouts"] != 2 {
		t.Fatal(counts)
	}
	sub := options{"url": "https://example.invalid/sub"}
	put(t, tmp+"/sub.demo", "running\nnow\nlast\n正在下载\n"+source(sub)+"\njob")
	l, err := lock("subscription.demo", -1)
	if err != nil {
		t.Fatal(err)
	}
	activeFailed := subscriptionFailed("demo", sub)
	l.Close()
	if activeFailed || !subscriptionFailed("demo", sub) || subscriptionFailed("demo", options{"url": "changed"}) {
		t.Fatal("active, interrupted or replaced subscription misidentified")
	}
}

func TestSweepPreservesActiveWorkAndRecovery(t *testing.T) {
	isolateJournal(t)
	prefix := tmp + "/" + workPrefix
	put(t, tmp+"/work.legacy/previous", "legacy")
	put(t, tmp+"/recovery-core", "prior")
	active := prefix + "123"
	put(t, active+"/new/pkg", "asset")
	owner, err := tryLockFile(active)
	if err != nil {
		t.Fatal(err)
	}
	for _, keep := range []string{"old", "new"} {
		path := prefix + keep
		put(t, path+"/recovery", keep)
		put(t, path+"/previous", "backup")
		put(t, path+"/new/pkg", "new")
		put(t, path+"/old/pkg", "old")
	}
	now := time.Now().Add(2 * time.Hour)
	sweep(options{}, now)
	owner.Close()
	if text(active+"/new/pkg") != "asset" {
		t.Fatal("removed active download")
	}
	sweep(options{}, now)
	if _, err := os.Stat(active); !os.IsNotExist(err) {
		t.Fatalf("abandoned download remains: %v", err)
	}
	if text(tmp+"/work.legacy/previous") != "legacy" || text(tmp+"/recovery-core") != "prior" {
		t.Fatal("removed unrelated recovery material")
	}
	for _, keep := range []string{"old", "new"} {
		saved := tmp + "/recovery." + keep
		if text(saved+"/previous") != "backup" || text(saved+"/old/pkg")+text(saved+"/new/pkg") != keep {
			t.Fatalf("wrong recovery files: %s", saved)
		}
	}
}
