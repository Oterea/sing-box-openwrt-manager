package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func isolate(t *testing.T) {
	t.Helper()
	oldB, oldT, oldC := base, tmp, core
	t.Cleanup(func() { base, tmp, core = oldB, oldT, oldC })
	dir := t.TempDir()
	base = dir + "/etc"
	tmp = dir + "/tmp"
	core = "/bin/false"
	if e := prepare(); e != nil {
		t.Fatal(e)
	}
}
func put(t *testing.T, path, v string) {
	t.Helper()
	if e := os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		t.Fatal(e)
	}
	if e := write(path, v); e != nil {
		t.Fatal(e)
	}
}
func TestPolicy(t *testing.T) {
	for _, c := range []struct {
		body, policy string
		ok           bool
	}{
		{"null", "basic", false}, {"{}", "basic", false}, {`{"outbounds":[]}`, "basic", false},
		{`{"outbounds":[{}]}`, "basic", true}, {`{"outbounds":[{}]}`, "inbound", false},
		{`{"inbounds":[{"type":"tun","interface_name":"custom0"}]}`, "inbound", true},
		{`{"inbounds":[{"type":"mixed","listen_port":8000}]}`, "transparent", false},
		{`{"inbounds":[{"type":"ebpf"}]}`, "transparent", true},
		{`{"inbounds":[{"type":"ebpf","local":{"enabled":false}}]}`, "transparent", true},
		{`{"inbounds":[{"type":"ebpf","shared":{"enabled":true,"interface":["eth0"]}}]}`, "transparent", true},
		{`{"inbounds":[{"type":"tun"}]}`, "transparent", true},
	} {
		if _, e := inspect([]byte(c.body), c.policy); (e == nil) != c.ok {
			t.Errorf("%s: %v", c.body, e)
		}
	}
}
func TestScheduler(t *testing.T) {
	isolate(t)
	sun := time.Date(2026, 1, 4, 3, 30, 0, 0, time.UTC)
	for spec, want := range map[string]bool{"30 3 * * 7": true, "*/15 3 * * 1-7": true, "30 3 10 * 0": true, "30 3 * * 1-5": false, "0 3 * * *": false, "*/0 * * * *": false, "5 * *": false, "30 3 * * 7,8": false} {
		if due(options{"restart_cron": spec, "restart_at": "03:30"}, "restart", sun) != want {
			t.Error(spec)
		}
	}
	if !due(options{"restart_at": "03:30"}, "restart", sun) {
		t.Fatal("daily")
	}
	if !strings.Contains(text(tmp+"/app.log"), "Cron") {
		t.Fatal("invalid schedule missing from log")
	}
	put(t, tmp+"/failure.log", "retain")
	put(t, tmp+"/app.log", "clear")
	sweep(options{"clear_cron": "30 3 * * *"}, sun)
	if text(tmp+"/failure.log") != "retain" || text(tmp+"/app.log") != "" {
		t.Fatal("log rotation")
	}
}
func TestLimits(t *testing.T) {
	c := options{"memory_mib": "128", "cpus": "2", "rlimit_as_soft": "4", "rlimit_as_hard": "unlimited", "rlimit_nproc_soft": "unlimited"}
	args, e := resources(c)
	if e != nil || strings.Join(args, ";") != "GOMEMLIMIT=128MiB;GOMAXPROCS=2;nproc=unlimited;as=4096 -1" {
		t.Fatal(args, e)
	}
	for _, pair := range [][2]string{{"", "3"}, {"10", "5"}, {"1", "unlimited"}, {"0", "0"}, {"2147483648", ""}} {
		if _, e = resources(options{"rlimit_nofile_soft": pair[0], "rlimit_nofile_hard": pair[1]}); e == nil {
			t.Fatal(pair)
		}
	}
}
func TestDownload(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.UserAgent() != "agent" {
			t.Error("UA missing")
		}
		switch r.URL.Path {
		case "/redirect":
			w.Header().Set("Subscription-Userinfo", "total=5")
			http.Redirect(w, r, "/ok", 302)
		case "/ok":
			w.Header().Set("Subscription-Userinfo", "total=90; upload=2;invalid=3")
			fmt.Fprint(w, " {} ")
		case "/big":
			w.Header().Set("Content-Length", "8388609")
		default:
			http.Error(w, "secret", 404)
		}
	}))
	defer s.Close()
	o := options{"url": s.URL + "/redirect", "user_agent": "agent"}
	b, e := download(o, false)
	if e != nil || string(b) != " {} " {
		t.Fatal(string(b), e)
	}
	key := source(o)
	o["url"] = s.URL + "/secret"
	if key == source(o) {
		t.Fatal("cache collision")
	}
	if _, e = download(o, true); e == nil || strings.Contains(e.Error(), "secret") {
		t.Fatal("leaked URL")
	}
	o["url"] = s.URL + "/big"
	if _, e = download(o, true); e == nil {
		t.Fatal("size")
	}
	if _, e = bounded(strings.NewReader(strings.Repeat("x", maxConfig+1)), -1); e == nil {
		t.Fatal("unbounded stream")
	}
}
func TestStorage(t *testing.T) {
	isolate(t)
	put(t, tmp+"/upload.demo.test", " {}\n")
	if e := saveProfile("demo", "test", "new"); e != nil {
		t.Fatal(e)
	}
	f := base + "/profiles/demo.json"
	if !same(f, []byte(" {}\n")) {
		t.Fatal("original bytes changed")
	}
	old, _ := os.Stat(f)
	put(t, f, " {}\n")
	now, _ := os.Stat(f)
	if !os.SameFile(old, now) || now.Mode().Perm() != 0600 {
		t.Fatal("redundant write or incorrect permissions")
	}
	put(t, tmp+"/upload.demo.test", "[]")
	if saveProfile("demo", "test", "new") == nil || saveProfile("../bad", "test", "new") == nil || text(f) != "{}" {
		t.Fatal("invalid profile")
	}
	pending, e := stage(f, []byte("new"))
	if e != nil {
		t.Fatal(e)
	}
	pending.discard()
	if pending.commit() == nil || text(f) != "{}" {
		t.Fatal("staging failure")
	}
	l, e := lock("slot", 0)
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	if _, e = lock("slot", -1); e == nil {
		t.Fatal("second lock acquired")
	}
	put(t, tmp+"/stopped", "new")
	if _, e = (task{epoch: "old"}).apply("start", candidate{checked: configInfo{binary: now}}); e == nil || !strings.Contains(e.Error(), "停止") {
		t.Fatal(e)
	}
}
func TestDiagnosticPrivacy(t *testing.T) {
	isolate(t)
	put(t, tmp+"/core.log", "dns: unexpected status: 502 HIDDEN\ndns: status=429 HIDDEN\nsmartdns: timeout\nsmart timeout\n")
	m := events(tmp + "/core.log")
	if m["dns_502"] != 1 || m["dns_429"] != 1 || m["smart_timeouts"] != 1 || m["timeouts"] != 2 {
		t.Fatal(m)
	}
	b, e := diagnostic(config{Main: options{"profile": "file:HIDDEN"}})
	if e != nil {
		t.Fatal(e)
	}
	gz, e := gzip.NewReader(bytes.NewReader(b))
	if e != nil {
		t.Fatal(e)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for i := 0; i < 3; i++ {
		if _, e = tr.Next(); e != nil {
			t.Fatal(e)
		}
		b, e = io.ReadAll(tr)
		if e != nil || bytes.Contains(b, []byte("HIDDEN")) {
			t.Fatal("sensitive data")
		}
	}
}
func BenchmarkInspect(b *testing.B) {
	for _, n := range []int{1, 5, 8} {
		b.Run(fmt.Sprintf("%dMiB", n), func(b *testing.B) {
			raw := []byte(`{"inbounds":[{"type":"mixed","listen_port":8080}],"outbounds":[` + strings.Repeat(`{"type":"direct","tag":"example"},`, (n<<20-128)/34) + `{}]}`)
			b.SetBytes(int64(len(raw)))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, e := inspect(raw, "inbound"); e != nil {
					b.Fatal(e)
				}
			}
		})
	}
}

func TestDownloadSlots(t *testing.T) {
	isolate(t)
	a, e := downloadSlot()
	if e != nil {
		t.Fatal(e)
	}
	defer a.Close()
	b, e := downloadSlot()
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if a.Name() == b.Name() {
		t.Fatal("reused active download slot")
	}
	for _, k := range []string{"download0", "download1"} {
		if f, e := lock(k, -1); e == nil {
			f.Close()
			t.Fatal("third simultaneous download allowed")
		}
	}
	a.Close()
	c, e := downloadSlot()
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	if c.Name() != a.Name() {
		t.Fatal("released slot not reused")
	}
}
func TestProfileAtomicity(t *testing.T) {
	isolate(t)
	path := base + "/profiles/test.json"
	put(t, path, "{}")
	for _, bad := range []string{"", "[1]", "{", strings.Repeat(" ", maxConfig) + "{}"} {
		put(t, tmp+"/upload.test.id", bad)
		if saveProfile("test", "id", "new") == nil || text(path) != "{}" {
			t.Fatal("invalid upload replaced valid profile")
		}
	}
	if saveProfile("../test", "id", "new") == nil {
		t.Fatal("path accepted")
	}
}

func TestEndpoints(t *testing.T) {
	isolate(t)
	q, e := inspect([]byte(`{"experimental":{"clash_api":{"external_controller":"[::]:9695","secret":"hidden"}},"services":[{"type":"api","listen_port":9696,"secret":"hidden","dashboard":{"enabled":true,"path":"zashboard"},"tls":{"enabled":true}}]}`), "basic")
	if e != nil {
		t.Fatal(e)
	}
	q.info.save()
	if strings.Contains(text(tmp+"/endpoints.json"), "controller") || len(q.info.Ports) != 1 || q.info.Ports[0] != (panel{9696, true, "Zashboard"}) || strings.Contains(text(tmp+"/endpoints.json"), "hidden") {
		t.Fatal(q.info)
	}
}

func TestLatestCheckFailure(t *testing.T) {
	isolate(t)
	job := task{dir: t.TempDir()}
	for _, body := range []string{"{}", `{"outbounds":[{}]}`} {
		put(t, tmp+"/check.log", "stale")
		if _, err := job.validate([]byte(body)); err == nil {
			t.Fatal("accepted invalid config")
		}
		got := text(tmp + "/check.log")
		if got == "" || got == "stale" || got != text(tmp+"/failure.log") {
			t.Fatal(got)
		}
	}
}

func TestPartialRefresh(t *testing.T) {
	_, err := taskSummary("subscription:a", []string{"a", "b"}, []string{"请重启生效", ""}, []error{nil, fmt.Errorf("b: timeout")}, nil)
	if err == nil {
		t.Fatal("missing failure")
	}
	for _, want := range []string{"已更新 1", "失败 1", "请重启生效", "b: timeout"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatal(err)
		}
	}
}

func TestUncertainMetadata(t *testing.T) {
	isolate(t)
	put(t, tmp+"/uncertain", "1")
	put(t, base+"/run/verified/block", "x")
	job := task{dir: t.TempDir()}
	if job.recordState("file:a", "verified", nil, true, configInfo{}, process{42, "1"}) == "" || text(tmp+"/uncertain") == "" {
		t.Fatal("silently committed")
	}
}

func TestCheckIdentity(t *testing.T) {
	d := t.TempDir()
	put(t, d+"/environ", checkMarker+"\x00")
	put(t, d+"/cmdline", "sing-box\x00run\x00")
	if ownCheck(d) {
		t.Fatal("excluded a running core")
	}
	put(t, d+"/cmdline", "sing-box\x00check\x00")
	if !ownCheck(d) {
		t.Fatal("own check not recognised")
	}
	put(t, d+"/environ", "OTHER_"+checkMarker+"\x00")
	if ownCheck(d) {
		t.Fatal("excluded unrelated check")
	}
}

func TestBrokenDownloadRetry(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			w.Header().Set("Content-Length", "100")
			fmt.Fprint(w, "abc")
			return
		}
		fmt.Fprint(w, "{}")
	}))
	defer server.Close()
	b, err := download(options{"url": server.URL, "retries": "2"}, false)
	if err != nil || string(b) != "{}" || requests.Load() != 2 {
		t.Fatal(err, string(b), requests.Load())
	}
	for _, tc := range []struct {
		err         error
		body, retry bool
		want        string
	}{
		{&net.DNSError{Name: "secret"}, false, true, "域名"},
		{&tls.CertificateVerificationError{}, false, false, "证书"},
		{os.ErrDeadlineExceeded, true, true, "下载超时"},
		{io.ErrUnexpectedEOF, true, true, "中断"},
		{errTooLarge, true, false, "8 MiB"},
	} {
		got, retry := transferFailure(tc.err, tc.body)
		if retry != tc.retry || !strings.Contains(got.Error(), tc.want) || strings.Contains(got.Error(), "secret") {
			t.Fatal(got)
		}
	}
}

func TestRequireCore(t *testing.T) {
	isolate(t)
	core = tmp + "/sing-box"
	if err := requireCore(); err == nil || !strings.Contains(err.Error(), "未找到") {
		t.Fatal(err)
	}
	put(t, core, "#!/bin/sh\n")
	if err := requireCore(); err == nil || !strings.Contains(err.Error(), "不可执行") {
		t.Fatal(err)
	}
	if err := os.Chmod(core, 0755); err != nil {
		t.Fatal(err)
	}
	if err := requireCore(); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(core, core+".link"); err != nil {
		t.Fatal(err)
	}
	core += ".link"
	if err := requireCore(); err != nil {
		t.Fatal(err)
	}
	core = tmp
	if requireCore() == nil {
		t.Fatal("directory accepted")
	}
}

func TestSubscriptionFailureDetails(t *testing.T) {
	isolate(t)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		code := 503
		if requests.Add(1) > 1 {
			code = 404
		}
		http.Error(w, "secret-response-body", code)
	}))
	defer server.Close()
	o := options{"url": server.URL + "/secret-path?token=secret-token", "retries": "1", "timeout": "5"}
	job := task{dir: t.TempDir(), c: config{Subs: map[string]options{"demo": o}}}
	last := "2026-01-01 12:30:00"
	put(t, tmp+"/sub.demo", "ok\n"+last+"\n"+last+"\nok\n"+source(o)+"\nold")
	_, err := job.subscription("demo", "refresh")
	if err == nil {
		t.Fatal("failed request succeeded")
	}
	status := text(tmp + "/sub.demo")
	fields := strings.Split(status, "\n")
	var detail string
	if len(fields) != 7 || fields[0] != "error" || fields[2] != last || fields[4] != source(o) || json.Unmarshal([]byte(fields[6]), &detail) != nil {
		t.Fatal("invalid subscription failure record")
	}
	for _, v := range []string{"下载订阅", "5 秒", "第 1 次", "HTTP 503", "第 2 次", "HTTP 404"} {
		if !strings.Contains(detail, v) {
			t.Fatal("missing", v, detail)
		}
	}
	if strings.Contains(status+err.Error(), "secret") || strings.Contains(detail, server.URL) {
		t.Fatal("sensitive data in subscription error")
	}
}

func TestCheckErrorDetail(t *testing.T) {
	isolate(t)
	core = tmp + "/mock-core"
	put(t, core, "#!/bin/sh\necho 'unknown field secret at line 12 column 8 https://example.com/secret' >&2\nexit 3\n")
	if err := os.Chmod(core, 0700); err != nil {
		t.Fatal(err)
	}
	_, err := (task{dir: t.TempDir()}).validate([]byte(`{"inbounds":[{"type":"mixed"}]}`))
	if err == nil {
		t.Fatal("failed check accepted")
	}
	detail := failureDetail("校验配置", err)
	if strings.Contains(detail, "secret") || !strings.Contains(detail, "退出码 3") || !strings.Contains(detail, "line 12 column 8") || !strings.Contains(detail, "配置字段") {
		t.Fatal(detail)
	}
}
