package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type nonempty bool

func (n *nonempty) UnmarshalJSON(b []byte) error {
	*n = len(b) > 1 && b[0] == '[' && bytes.TrimSpace(b[1:])[0] != ']'
	return nil
}

type inbound struct {
	Type    string
	Network json.RawMessage
	Device  string `json:"interface_name"`
	Port    int    `json:"listen_port"`
	Local   struct{ Enabled *bool }
	Shared  struct {
		Enabled   *bool
		Interface json.RawMessage
	}
}

// Cache only public dashboard coordinates. rpcd must never parse the full
// running config or return a service's credentials to the browser.
type panel struct {
	Port  int    `json:"port"`
	TLS   bool   `json:"tls"`
	Title string `json:"title"`
}
type endpointInfo struct {
	folders    []string
	Ports      []panel `json:"ports"`
	Controller string  `json:"controller"`
}

var controllerAddress = regexp.MustCompile(`^([a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):[0-9]+$`)

func (info endpointInfo) save() {
	b, _ := json.Marshal(info)
	if publish(tmp+"/endpoints.json", b) != nil {
		os.Remove(tmp + "/endpoints.json")
		logLine("保存面板地址失败")
	}
}

type targets struct {
	binary     os.FileInfo
	info       endpointInfo
	Tun, Links []string
	BPF        bool
	Ports      map[int]bool
	UDP        map[int]bool
}

func device(s string) bool {
	return s != "" && s != "." && s != ".." && len(s) <= 15 && !strings.ContainsAny(s, "/\x00\n\r\t ")
}
func inspect(b []byte, policy string) (targets, error) {
	var c struct {
		Inbounds                        []inbound
		Outbounds, Endpoints, Providers nonempty
		Services                        []struct {
			Type      string
			Port      int `json:"listen_port"`
			TLS       struct{ Enabled bool }
			Dashboard struct {
				Enabled bool
				Path    string
			}
		}
		Experimental struct {
			Clash struct {
				Controller string `json:"external_controller"`
			} `json:"clash_api"`
		}
	}
	t := targets{Ports: map[int]bool{}}
	if json.Unmarshal(b, &c) != nil {
		return t, errors.New("配置不是有效的 sing-box JSON 对象")
	}
	if len(c.Inbounds) == 0 {
		if policy != "basic" {
			return t, errors.New("缺少入站配置")
		}
		if !(c.Outbounds || len(c.Services) > 0 || c.Endpoints || c.Providers) {
			return t, errors.New("空配置")
		}
	}
	t.info.Ports = []panel{}
	for _, svc := range c.Services {
		if svc.Type != "api" || !svc.Dashboard.Enabled || svc.Port <= 0 || svc.Port > 65535 {
			continue
		}
		title := "Dashboard"
		if svc.Dashboard.Path == "zashboard" {
			title = "Zashboard"
		}
		if svc.Dashboard.Path == "dashboard" || svc.Dashboard.Path == "zashboard" {
			t.info.folders = append(t.info.folders, svc.Dashboard.Path)
		}
		t.info.Ports = append(t.info.Ports, panel{svc.Port, svc.TLS.Enabled, title})
	}
	if v := c.Experimental.Clash.Controller; len(v) <= 261 && controllerAddress.MatchString(v) {
		t.info.Controller = v
	}
	transparent := false
	for _, in := range c.Inbounds {
		switch in.Type {
		case "":
			return t, errors.New("入站缺少 type")
		case "tun":
			if in.Device != "" && !device(in.Device) {
				return t, errors.New("无效的 TUN 接口")
			}
			t.Tun = append(t.Tun, in.Device)
			transparent = true
		case "ebpf":
			// MiChongs defaults to local mode when both switches are absent.
			local, shared := in.Local.Enabled, in.Shared.Enabled
			if (local != nil || shared != nil) && (local == nil || !*local) && (shared == nil || !*shared) {
				return t, errors.New("eBPF 未启用 local 或 shared")
			}
			t.BPF = true
			transparent = true
			if shared != nil && *shared && len(in.Shared.Interface) > 0 {
				var names []string
				var one string
				if json.Unmarshal(in.Shared.Interface, &one) == nil {
					names = []string{one}
				} else if json.Unmarshal(in.Shared.Interface, &names) != nil {
					return t, errors.New("无效的共享接口")
				}
				for _, dev := range names {
					if !device(dev) {
						return t, errors.New("无效的共享接口")
					}
					t.Links = append(t.Links, dev)
				}
			}
		case "redirect", "tproxy", "direct":
			if in.Type != "direct" {
				transparent = true
			}
			if in.Port > 0 {
				var network string
				var networks []string
				if json.Unmarshal(in.Network, &network) == nil && network != "" {
					networks = []string{network}
				} else {
					json.Unmarshal(in.Network, &networks)
				}
				if len(networks) == 0 || slices.Contains(networks, "tcp") {
					t.Ports[in.Port] = true
				}
				if in.Type != "redirect" && slices.Contains(networks, "udp") {
					if t.UDP == nil {
						t.UDP = map[int]bool{}
					}
					t.UDP[in.Port] = true
				}
			}
		case "mixed", "socks", "http":
			if in.Port > 0 {
				t.Ports[in.Port] = true
			}
		}
	}
	if policy == "transparent" && !transparent {
		return t, errors.New("缺少透明代理入站")
	}
	return t, nil
}
func recordCheckError(err error) {
	msg := stamp() + "\n" + err.Error() + "\n"
	write(tmp+"/failure.log", msg)
	write(tmp+"/check.log", msg)
}

func (t task) validate(b []byte) (targets, error) {
	wanted, e := inspect(b, t.c.Main["policy"])
	if e != nil {
		recordCheckError(e)
		return wanted, e
	}
	if err := requireCore(); err != nil {
		recordCheckError(err)
		return wanted, err
	}
	path := t.work("candidate.json")
	if e = publish(path, b); e != nil {
		return wanted, e
	}
	l, e := lock("check", 0)
	if e != nil {
		return wanted, e
	}
	defer l.Close()
	f, e := os.Create(t.work("check.log"))
	if e != nil {
		return wanted, e
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	wanted.binary, e = os.Stat(core)
	if e != nil {
		f.Close()
		return wanted, e
	}
	cmd := exec.CommandContext(ctx, core, "-D", base+"/run", "-c", path, "check", "--disable-color")
	cmd.Env = append(os.Environ(), checkMarker)
	cmd.Stdout = f
	cmd.Stderr = f
	e = cmd.Run()
	f.Close()
	if e != nil {
		r, err := os.Open(f.Name())
		if err == nil {
			defer r.Close()
			msg, _ := io.ReadAll(io.LimitReader(r, 65536))
			if len(msg) == 0 {
				msg = []byte(e.Error())
			}
			detail := stamp() + "\n" + string(msg)
			write(tmp+"/failure.log", detail)
			write(tmp+"/check.log", detail)
		}
		return wanted, errors.New("sing-box check 失败，请查看检查日志")
	}
	return wanted, os.Rename(f.Name(), tmp+"/check.log")
}

type process struct {
	pid   int
	start string
}

func (p process) dir() string { return "/proc/" + strconv.Itoa(p.pid) }
func managed() process {
	n, _ := strconv.Atoi(text(tmp + "/core.pid"))
	return processAt(n)
}
func processAt(n int) process {
	if n <= 1 {
		return process{}
	}
	p := process{pid: n}
	parts := strings.Fields(text(p.dir() + "/stat"))
	if len(parts) < 22 || parts[1] != "(sing-box)" || parts[2] == "Z" || parts[2] == "X" {
		return process{}
	}
	env, _ := os.ReadFile(p.dir() + "/environ")
	if !slices.ContainsFunc(bytes.Split(env, []byte{0}), func(v []byte) bool { return string(v) == "SING_BOX_OPENWRT_MANAGER=1" }) {
		return process{}
	}
	p.start = parts[21]
	return p
}

const checkMarker = "SING_BOX_OPENWRT_MANAGER_CHECK=1"

// Do not wait for slow validation while holding the service lock.
func ownCheck(dir string) bool {
	env, _ := os.ReadFile(dir + "/environ")
	if !bytes.Contains(append([]byte{0}, env...), []byte("\x00"+checkMarker+"\x00")) {
		return false
	}
	cmd, _ := os.ReadFile(dir + "/cmdline")
	return bytes.Contains(cmd, []byte("\x00check\x00"))
}
func checkForeign(except process) error {
	paths, _ := filepath.Glob("/proc/[0-9]*/comm")
	for _, f := range paths {
		dir := filepath.Dir(f)
		if text(f) != "sing-box" || ownCheck(dir) {
			continue
		}
		if except.pid > 0 && dir == except.dir() && processAt(except.pid) == except {
			continue
		}
		argv, _ := os.ReadFile(dir + "/cmdline")
		if args := bytes.Split(argv, []byte{0}); len(args) == 3 && string(args[1]) == "version" && len(args[2]) == 0 {
			continue
		}
		stat := strings.Fields(text(dir + "/stat"))
		if len(stat) > 2 && stat[1] == "(sing-box)" && stat[2] != "Z" {
			return fmt.Errorf("已有其他 sing-box 进程（PID %s），请先检查 Momo 或系统服务", filepath.Base(dir))
		}
	}
	return nil
}
func owners(dir string) map[string]bool {
	result := map[string]bool{}
	files, _ := os.ReadDir(dir + "/fd")
	for _, f := range files {
		v, e := os.Readlink(dir + "/fd/" + f.Name())
		if e == nil && strings.HasPrefix(v, "socket:[") {
			result[v] = true
		}
	}
	return result
}
func listenerError(dir, protocol string, ports map[int]bool, old map[string]bool) error {
	own := owners(dir)
	for k := range old {
		delete(own, k)
	}
	seen := map[int]bool{}
	for _, name := range []string{protocol, protocol + "6"} {
		f, e := os.Open(dir + "/net/" + name)
		if e != nil {
			continue
		}
		scan := bufio.NewScanner(f)
		for scan.Scan() {
			if protocol == "tcp" && !bytes.Contains(scan.Bytes(), []byte(" 0A ")) {
				continue
			}
			fields := strings.Fields(scan.Text())
			if len(fields) < 10 || (protocol == "tcp" && fields[3] != "0A") || (protocol == "udp" && fields[3] != "07") || !own["socket:["+fields[9]+"]"] {
				continue
			}
			_, hex, _ := strings.Cut(fields[1], ":")
			port, _ := strconv.ParseUint(hex, 16, 16)
			if ports[int(port)] {
				seen[int(port)] = true
			}
			if len(seen) == len(ports) {
				f.Close()
				return nil
			}
		}
		f.Close()
	}
	for port := range ports {
		if !seen[port] {
			return fmt.Errorf("%s %d 未就绪或监听不属于新实例", strings.ToUpper(protocol), port)
		}
	}
	return nil
}
func up(root, dev string) bool {
	flags, e := strconv.ParseUint(text(root+"/"+dev+"/flags"), 0, 64)
	return e == nil && flags&1 == 1
}
func (t targets) probe(dir, net string, old map[string]bool) error {
	for _, dev := range t.Links {
		if !up(net, dev) {
			return fmt.Errorf("共享接口 %s 未启用", dev)
		}
	}
	if len(t.Tun) > 0 || t.BPF {
		var devices []string
		bpf := false
		files, _ := os.ReadDir(dir + "/fdinfo")
		for _, f := range files {
			if bpf && len(t.Tun) == 0 {
				break
			}
			for _, line := range strings.Split(text(dir+"/fdinfo/"+f.Name()), "\n") {
				k, v, _ := strings.Cut(line, ":")
				v = strings.TrimSpace(v)
				if k == "iff" && device(v) && up(net, v) {
					devices = append(devices, v)
				}
				if k == "prog_id" {
					n, _ := strconv.Atoi(v)
					if n > 0 {
						bpf = true
					}
				}
			}
		}
		if t.BPF && !bpf {
			return errors.New("未检测到核心持有的 eBPF 程序")
		}
		for _, d := range t.Tun {
			if len(devices) == 0 || d != "" && !slices.Contains(devices, d) {
				return fmt.Errorf("TUN 接口未就绪 %s", d)
			}
		}
	}
	if len(t.Ports) > 0 {
		if err := listenerError(dir, "tcp", t.Ports, old); err != nil {
			return err
		}
	}
	if len(t.UDP) > 0 {
		return listenerError(dir, "udp", t.UDP, old)
	}
	return nil
}

// A PID alone cannot confirm a reload. A previous TUN or BPF descriptor
// may still exist during SIGHUP, so only fresh TCP sockets qualify there.
func (t targets) fastProbe(reload bool) bool {
	return len(t.Ports) > 0 || len(t.UDP) > 0 || !reload && (len(t.Tun) > 0 || t.BPF)
}

func ready(t targets, expect process, old map[string]bool) (process, error) {
	start := time.Now()
	var pinned process
	err := waitReady(expect, t.fastProbe(expect.pid > 0), managed, func(p process) error {
		pinned = p
		return t.probe(p.dir(), "/sys/class/net", old)
	}, func() time.Duration { return time.Since(start) }, time.Sleep)
	if err != nil {
		return process{}, err
	}
	return pinned, nil
}

// Pin the first process. A procd respawn cannot validate a failed candidate.
// Longer deadlines cost nothing when the sockets and devices are ready.
func waitReady(p process, fast bool, current func() process, probe func(process) error, elapsed func() time.Duration, sleep func(time.Duration)) error {
	const deadline = 20 * time.Second
	window := 900 * time.Millisecond
	if p.pid > 0 {
		window = 300 * time.Millisecond
	}
	if !fast {
		window = 5 * time.Second
	}
	stableSince := time.Duration(-1)
	delay := 25 * time.Millisecond
	var reason error
	for elapsed() <= deadline {
		now := elapsed()
		live := current()
		if p.pid != 0 && live != p {
			return fmt.Errorf("核心 PID %d 已退出或被替换", p.pid)
		}
		if live.pid == 0 {
			if now >= 4*time.Second {
				return errors.New("未发现托管核心进程，请检查 procd 和核心日志")
			}
		} else {
			p = live
			reason = probe(p)
			if current() != p {
				return errors.New("健康检查期间核心进程发生变化")
			}
			if reason != nil {
				stableSince = -1
			} else if stableSince < 0 {
				stableSince = elapsed()
			} else if now-stableSince >= window {
				return nil
			}
		}
		remaining := deadline - elapsed()
		if remaining <= 0 {
			break
		}
		if stableSince >= 0 {
			delay = min(250*time.Millisecond, window-(now-stableSince))
		}
		sleep(min(remaining, delay))
		delay = min(delay*2, 250*time.Millisecond)
	}
	if reason == nil {
		reason = errors.New("未达到连续稳定时间")
	}
	return fmt.Errorf("核心 PID %d 健康检查超时，%w", p.pid, reason)
}
