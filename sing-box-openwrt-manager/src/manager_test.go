package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/tls"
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
		{`{"inbounds":[{"type":"tun","interface_name":"../x"}]}`, "inbound", false},
		{`{"inbounds":[{"type":"mixed","listen_port":8000}]}`, "transparent", false},
		{`{"inbounds":[{"type":"ebpf"}]}`, "transparent", true},
		{`{"inbounds":[{"type":"ebpf","local":{"enabled":false}}]}`, "transparent", false},
		{`{"inbounds":[{"type":"ebpf","shared":{"enabled":true,"interface":["eth0"]}}]}`, "transparent", true},
		{`{"inbounds":[{"type":"tun"}]}`, "transparent", true},
	} {
		if _, e := inspect([]byte(c.body), c.policy); (e == nil) != c.ok {
			t.Errorf("%s: %v", c.body, e)
		}
	}
}
func TestHealth(t *testing.T) {
	d := t.TempDir()
	net := d + "/netdev"
	put(t, d+"/fdinfo/1", "iff: tun0")
	put(t, d+"/fdinfo/2", "prog_id: 5")
	put(t, net+"/tun0/flags", "0x1")
	put(t, net+"/eth0/flags", "0x1")
	put(t, d+"/net/tcp", "1: 00000000:1F40 remote 0A 0 0 0 0 0 55")
	if e := os.Mkdir(d+"/fd", 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink("socket:[55]", d+"/fd/4"); e != nil {
		t.Fatal(e)
	}
	q := targets{Tun: []string{"tun0"}, Links: []string{"eth0"}, BPF: true, Ports: map[int]bool{8000: true}}
	if q.probe(d, net, nil) != nil || q.probe(d, net, map[string]bool{"socket:[55]": true}) == nil {
		t.Fatal("socket ownership")
	}
	put(t, net+"/tun0/flags", "0x0")
	if q.probe(d, net, nil) == nil {
		t.Fatal("down TUN accepted")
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
	b, q, e := download(o, false)
	if e != nil || string(b) != " {} " || q != `{"total":90,"upload":2}` {
		t.Fatal(string(b), q, e)
	}
	key := source(o)
	o["url"] = s.URL + "/secret"
	if key == source(o) {
		t.Fatal("cache collision")
	}
	if _, _, e = download(o, true); e == nil || strings.Contains(e.Error(), "secret") {
		t.Fatal("leaked URL")
	}
	o["url"] = s.URL + "/big"
	if _, _, e = download(o, true); e == nil {
		t.Fatal("size")
	}
	if _, e = bounded(strings.NewReader(strings.Repeat("x", maxConfig+1)), -1); e == nil {
		t.Fatal("unbounded stream")
	}
}
func TestStorage(t *testing.T) {
	isolate(t)
	put(t, tmp+"/upload.demo.test", " {}\n")
	if e := saveProfile("demo", "test"); e != nil {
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
	if saveProfile("demo", "test") == nil || saveProfile("../bad", "test") == nil || text(f) != "{}" {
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
	if _, e = (task{epoch: "old"}).apply("start", candidate{targets: targets{Ports: map[int]bool{}}}); e == nil || !strings.Contains(e.Error(), "停止") {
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
		if saveProfile("test", "id") == nil || text(path) != "{}" {
			t.Fatal("invalid upload replaced valid profile")
		}
	}
	if saveProfile("../test", "id") == nil {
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
	if q.info.Controller != "[::]:9695" || len(q.info.Ports) != 1 || q.info.Ports[0] != (panel{9696, true, "Zashboard"}) || strings.Contains(text(tmp+"/endpoints.json"), "hidden") {
		t.Fatal(q.info)
	}
}

func TestReadiness(t *testing.T) {
	const ms = time.Millisecond
	p := process{42, "1"}
	other := process{42, "2"}
	for _, tc := range []struct {
		name      string
		fast      bool
		processAt func(time.Duration) process
		probe     func(time.Duration) bool
		min, max  time.Duration
		fail      bool
	}{
		{"ready", true, nil, nil, 900 * ms, 1000 * ms, false},
		{"delayed pid", true, func(d time.Duration) process {
			if d < 200*ms {
				return process{}
			}
			return p
		}, nil, 1100 * ms, 1300 * ms, false},
		{"transient", true, nil, func(d time.Duration) bool { return d < 150*ms || d >= 600*ms }, 1500 * ms, 1800 * ms, false},
		{"early exit", true, func(d time.Duration) process {
			if d >= 180*ms {
				return process{}
			}
			return p
		}, nil, 180 * ms, 300 * ms, true},
		{"pid reused", true, func(d time.Duration) process {
			if d >= 50*ms {
				return other
			}
			return p
		}, nil, 50 * ms, 300 * ms, true},
		{"missing listener", true, nil, func(time.Duration) bool { return false }, 20 * time.Second, 20 * time.Second, true},
		{"pid only", false, nil, nil, 5 * time.Second, 5200 * ms, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var now time.Duration
			err := waitReady(process{}, tc.fast, func() process {
				if tc.processAt != nil {
					return tc.processAt(now)
				}
				return p
			}, func(process) error {
				if tc.probe != nil && !tc.probe(now) {
					return fmt.Errorf("未就绪")
				}
				return nil
			}, func() time.Duration { return now }, func(d time.Duration) { now += d })
			if (err != nil) != tc.fail || now < tc.min || now > tc.max {
				t.Fatalf("elapsed %v, error %v", now, err)
			}
		})
	}
	tun := targets{Tun: []string{"tun0"}}
	if tun.fastProbe(true) || !tun.fastProbe(false) || (targets{}).fastProbe(false) {
		t.Fatal("unsafe early readiness")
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
	if job.recordState("file:a", "verified", nil, true, targets{}, process{42, "1"}) == "" || text(tmp+"/uncertain") == "" {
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
	b, _, err := download(options{"url": server.URL, "retries": "2"}, false)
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
