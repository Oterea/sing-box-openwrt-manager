package main

import (
	"os"
	"strings"
	"testing"
)

func TestReplaceWrtbox(t *testing.T) {
	unrelated := "# keep\nhttps://sing-box-openwrt-manager.pages.dev/openwrt-25.12/x86_64/packages.adb\nhttps://wrtbox.pages.dev.example.org/feed\n"
	old := unrelated + "# https://wrtbox.czuouo.workers.dev/old\n" + feedBase + "stable/direct/x86_64/packages.adb\n"
	target := feedBase + "michongs/ghproxy/x86_64/packages.adb"
	for i := 0; i < 2; i++ {
		old = replaceFeed(old, target)
		if old != unrelated+target+"\n" {
			t.Fatal(old)
		}
	}
	for _, bad := range []string{"official-auto", "system-direct", "stable-../", "beta-auto;id", "stable-server\n"} {
		if feedChoice.MatchString(bad) {
			t.Fatal(bad)
		}
	}
	if digest([]byte(wrtKey)) != "2002227e36c100a03ab8928975586e7083153b94251b5796f5710060fa996390" {
		t.Fatal("unexpected wrtbox key")
	}
}
func TestWrtboxPackages(t *testing.T) {
	for _, arch := range []string{"aarch64_generic", "x86_64"} {
		for _, v := range []string{"1.14.12-r0", "1.15.0_beta7-r0", "1.15.0_beta7_p3-r0"} {
			url := "https://github.com/Oterea/wrtbox/releases/download/sing-box-v" + v + "/sing-box_" + v + "_openwrt_" + arch + ".apk"
			if candidateVersion(url, arch) != v || candidateVersion(url, "arm") != "" {
				t.Fatal(url)
			}
		}
	}
	for _, bad := range []string{"sing-box_1;id_openwrt_x86_64.apk", "sing-box-smart_1_openwrt_x86_64.apk", "sing-box_1_openwrt_x86_64.apk.bak"} {
		if candidateVersion(bad, "x86_64") != "" {
			t.Fatal(bad)
		}
	}
}
func TestManualCoreRecovery(t *testing.T) {
	isolate(t)
	core = tmp + "/sing-box"
	for _, link := range []bool{false, true} {
		original := core
		if link {
			original = tmp + "/custom"
			if e := os.Symlink(original, core); e != nil {
				t.Fatal(e)
			}
		}
		if e := os.WriteFile(original, []byte("previous"), 0755); e != nil {
			t.Fatal(e)
		}
		backup := t.TempDir() + "/backup"
		if e := backupCore(backup); e != nil {
			t.Fatal(e)
		}
		if e := os.Remove(core); e != nil {
			t.Fatal(e)
		}
		put(t, core, "new")
		if e := restoreCore(backup); e != nil || text(core) != "previous" || requireCore() != nil {
			t.Fatal(e)
		}
		if link {
			if v, _ := os.Readlink(core); v != original {
				t.Fatal("lost symlink")
			}
		}
		os.Remove(core)
	}
}
func TestFetchRequiresVerification(t *testing.T) {
	dir := t.TempDir() + "/new"
	_, e := fetchPackage(dir, "1.0-r0", func(args ...string) (string, error) {
		if args[0] == "fetch" {
			put(t, dir+"/sing-box-1.0-r0.apk", "invalid")
			return "", nil
		}
		return "", os.ErrPermission
	})
	if e == nil || !strings.Contains(e.Error(), "签名") {
		t.Fatal(e)
	}
}

func TestFeedCommit(t *testing.T) {
	isolate(t)
	key, mode, list := tmp+"/key", tmp+"/auto", tmp+"/list"
	put(t, key, "old")
	put(t, list, "https://other.example/repo")
	s := feedState{Mode: "auto", URL: feedBase + "beta/direct/x86_64/packages.adb"}
	if commitFeed(s, key, mode, tmp) == nil || text(key) != "old" {
		t.Fatal("published partial feed")
	}
	if err := commitFeed(s, key, mode, list); err != nil {
		t.Fatal(err)
	}
	if text(mode) != s.URL || text(key) != strings.TrimSpace(wrtKey) || text(list) != "https://other.example/repo\n"+s.URL {
		t.Fatal("incorrect saved source")
	}
}
