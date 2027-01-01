package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var dnsStatus = regexp.MustCompile(`\b(?:status(?:[ _-]?code)?|http(?:/[0-9.]+)?)[ :=]+(502|429)\b`)
var dnsLine = regexp.MustCompile(`\b(?:dns|doh)\b`)
var smartLine = regexp.MustCompile(`\bsmart\b`)

// Export counts only. Neither user log messages nor raw JSON enter the archive.
func events(path string) map[string]int64 {
	f, e := os.Open(path)
	if e != nil {
		return nil
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil {
		return nil
	}
	size := min(st.Size(), 65536)
	counts := map[string]int64{"bytes": st.Size(), "modified_unix": st.ModTime().Unix(), "tail_bytes": size, "errors": 0, "timeouts": 0, "smart_timeouts": 0, "dns_502": 0, "dns_429": 0, "rollback": 0}
	sc := bufio.NewScanner(io.NewSectionReader(f, st.Size()-size, size))
	sc.Buffer(make([]byte, 4096), 65537)
	for sc.Scan() {
		line := strings.ToLower(sc.Text())
		var ev event
		structured := strings.HasPrefix(line, "{") && json.Unmarshal(sc.Bytes(), &ev) == nil && ev.Level != ""
		if (structured && ev.Level == "ERROR") || (!structured && contains(line, "error", "fatal", "失败")) {
			counts["errors"]++
		}
		if timedOut(ev, line) {
			counts["timeouts"]++
			if smartLine.MatchString(line) {
				counts["smart_timeouts"]++
			}
		}
		if dnsLine.MatchString(line) {
			if m := dnsStatus.FindStringSubmatch(line); m != nil {
				counts["dns_"+m[1]]++
			}
		}
		if structured && ev.Stage == "rollback" || !structured && strings.Contains(line, "已恢复原服务") {
			counts["rollback"]++
		}
	}
	return counts
}

// Structured subscription details include the configured timeout even
// for HTTP failures. Only count actual failures and retry outcomes.
func timedOut(ev event, line string) bool {
	if ev.Kind == "timeout" {
		return true
	}
	if ev.Level != "" {
		if ev.Level != "ERROR" && ev.Level != "WARN" {
			return false
		}
		line = ev.Message
		switch {
		case ev.Stage == "retry":
			line = ev.Detail
		case ev.Kind == "subscription":
			if _, cause, ok := strings.Cut(line, " · "); ok {
				line = cause
			}
			if strings.Contains(ev.Detail, "sing-box check 超时") {
				return true
			}
		}
		line = strings.ToLower(line)
	}
	return contains(line, "timeout", "timed out", "deadline exceeded", "超时")
}

func contains(s string, terms ...string) bool {
	for _, term := range terms {
		if strings.Contains(s, term) {
			return true
		}
	}
	return false
}
func metrics(p string, keys ...string) map[string]int64 {
	m := map[string]int64{}
	for _, line := range strings.Split(text(p), "\n") {
		k, s, _ := strings.Cut(line, ":")
		for _, key := range keys {
			if key == k {
				if v := strings.Fields(s); len(v) > 0 {
					m[k], _ = strconv.ParseInt(v[0], 10, 64)
				}
			}
		}
	}
	return m
}

// Keep the same interpretation of an interrupted download as rpcd. A writer
// holds its subscription lock until after publishing the final status.
func subscriptionFailed(id string, o options) bool {
	path := tmp + "/sub." + id
	raw := text(path)
	fields := strings.Split(raw, "\n")
	if len(fields) < 5 || fields[4] == "" || fields[4] != source(o) {
		return false
	}
	if fields[0] != "running" {
		return fields[0] == "error"
	}
	l, err := tryLockFile(tmp + "/subscription." + id + ".lock")
	if err != nil && !os.IsNotExist(err) {
		return false
	}
	if l != nil {
		defer l.Close()
	}
	// A worker may have finished between the initial read and the lock probe.
	current := text(path)
	final := strings.Split(current, "\n")
	return current == raw || len(final) >= 5 && final[4] == fields[4] && final[0] == "error"
}

func diagnostic(c config) ([]byte, error) {
	sys := map[string]any{"created_unix": time.Now().Unix(), "kernel": text("/proc/sys/kernel/osrelease"), "arch": runtime.GOARCH, "memory_kib": metrics("/proc/meminfo", "MemTotal", "MemAvailable", "SwapTotal", "SwapFree"), "nr_open": text("/proc/sys/fs/nr_open")}
	if m := regexp.MustCompile(`DISTRIB_RELEASE='([a-zA-Z0-9._-]+)'`).FindStringSubmatch(text("/etc/openwrt_release")); m != nil {
		sys["openwrt"] = m[1]
	}
	if b, e := exec.Command(core, "version").Output(); e == nil {
		if m := regexp.MustCompile(`^sing-box version ([a-zA-Z0-9.+_-]+)`).FindSubmatch(b); m != nil {
			sys["sing_box"] = string(m[1])
		}
	}
	if b, e := exec.Command("apk", "--repositories-file", "/dev/null", "info", "-e", "-v", name, "luci-app-"+name).Output(); e == nil {
		sys["packages"] = regexp.MustCompile(`(?m)^(luci-app-)?sing-box-openwrt-manager-[0-9][A-Za-z0-9._+~-]*$`).FindAllString(string(b), -1)
	}
	if installed, ok := sys["packages"].([]string); ok {
		if versions, e := parsePair(strings.Join(installed, "\n"), ""); e == nil {
			sys["packages_consistent"] = versions.manager == versions.luci
		}
	}
	sys["created_local"] = time.Now().Format(time.RFC3339)
	sys["uptime_seconds"] = strings.Split(text("/proc/uptime"), " ")[0]
	for _, dir := range []string{"/tmp", "/etc"} {
		var st syscall.Statfs_t
		if syscall.Statfs(dir, &st) == nil {
			sys[dir+"_free_bytes"] = uint64(st.Bavail) * uint64(st.Bsize)
		}
	}
	p := managed()
	sel, _, _ := strings.Cut(c.Main["profile"], ":")
	if sel != "file" && sel != "subscription" {
		sel = "none"
	}
	failures := 0
	for id, o := range c.Subs {
		if idPattern.MatchString(id) && subscriptionFailed(id, o) {
			failures++
		}
	}
	state := runtimeState()
	service := map[string]any{"state": state.State, "running": state.State == "running", "selected": sel, "selected_is_active": p.pid > 0 && sel != "none" && c.Main["profile"] == text(tmp+"/active"), "boot": c.Main["enabled"] == "1", "fast_reload": c.Main["fast_reload"] == "1", "verified_marker": text(base+"/run/verified") != "", "uncertain": text(tmp+"/uncertain") != "", "subscriptions": len(c.Subs), "update_errors": failures}
	if p.pid > 0 {
		service["rss_kib"] = metrics(p.dir()+"/status", "VmRSS")["VmRSS"]
		ticks, _ := strconv.ParseFloat(p.start, 64)
		var up float64
		fmt.Sscan(text("/proc/uptime"), &up)
		service["uptime_seconds"] = max(0, int(up-ticks/100))
		limits := map[string][]string{}
		pattern := regexp.MustCompile(`^Max (open files|processes|address space|data size|stack size)\s+(\d+|unlimited)\s+(\d+|unlimited)`)
		for _, line := range strings.Split(text(p.dir()+"/limits"), "\n") {
			if m := pattern.FindStringSubmatch(line); m != nil {
				limits[m[1]] = m[2:]
			}
		}
		service["limits"] = limits
	}
	logs := map[string]any{}
	for _, k := range []string{"app", "core", "check", "failure", "update", "subscription"} {
		if counts := events(tmp + "/" + k + ".log"); counts != nil {
			logs[k] = counts
		}
	}
	var out bytes.Buffer
	gz := gzip.NewWriter(&out)
	tw := tar.NewWriter(gz)
	for _, v := range []struct {
		name string
		data any
	}{{"system", sys}, {"service", service}, {"events", logs}, {"operations", diagnosticHistory()}} {
		b, e := json.Marshal(v.data)
		if e != nil {
			return nil, e
		}
		if e = tw.WriteHeader(&tar.Header{Name: v.name + ".json", Size: int64(len(b)), Mode: 0600}); e != nil {
			return nil, e
		}
		if _, e = tw.Write(b); e != nil {
			return nil, e
		}
	}
	if e := tw.Close(); e != nil {
		return nil, e
	}
	if e := gz.Close(); e != nil {
		return nil, e
	}
	return out.Bytes(), nil
}

// Export machine-generated fields only. Neither messages nor command output
// are safe to share, even after redaction.
func diagnosticHistory() map[string]any {
	result := map[string]any{}
	var recent []event
	add := func(line string) (event, bool) {
		var ev event
		if json.Unmarshal([]byte(line), &ev) != nil || ev.Job == "" {
			return event{}, false
		}
		ev.Message, ev.Detail = "", ""
		return ev, true
	}
	for _, file := range []string{"app.log.1", "app.log"} {
		f, e := os.Open(tmp + "/" + file)
		if e != nil {
			continue
		}
		st, e := f.Stat()
		if e != nil {
			f.Close()
			continue
		}
		b, _ := io.ReadAll(io.NewSectionReader(f, max(0, st.Size()-65536), 65536))
		f.Close()
		for _, line := range strings.Split(string(b), "\n") {
			if ev, ok := add(line); ok {
				recent = append(recent, ev)
			}
		}
	}
	result["recent"] = recent[max(0, len(recent)-40):]
	for _, key := range []string{"error", "index-manager-check", "index-manager-upgrade", "result-manager-check", "result-manager-upgrade", "result-start", "result-boot", "result-stop", "result-restart", "result-reload", "result-core-install", "result-core-check", "result-core-save", "repair-manager-upgrade", "rollback"} {
		if ev, ok := add(text(tmp + "/last-" + key + ".json")); ok {
			result[key] = ev
		}
	}
	return result
}
