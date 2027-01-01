package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	Type string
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

type configInfo struct {
	binary os.FileInfo
	info   endpointInfo
}

func inspect(b []byte, policy string) (configInfo, error) {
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
	var t configInfo
	if err := json.Unmarshal(b, &c); err != nil {
		var syntax *json.SyntaxError
		if errors.As(err, &syntax) {
			return t, fmt.Errorf("配置不是有效的 JSON，错误位置在第 %d 字节", syntax.Offset)
		}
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
		case "tun", "ebpf", "redirect", "tproxy":
			transparent = true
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

var checkPosition = regexp.MustCompile(`(?i)(?:line|row) [0-9]{1,9},? (?:column|col) [0-9]{1,9}\b`)
var checkHints = []struct{ match, label string }{
	{"unknown field", "存在核心不支持的配置字段"},
	{"unknown inbound type", "存在核心不支持的入站类型"},
	{"unknown outbound type", "存在核心不支持的出站类型"},
	{"cannot unmarshal", "配置字段类型不匹配"},
	{"no such file or directory", "配置引用的文件或目录不存在"},
	{"permission denied", "访问配置资源时权限不足"},
	{"duplicate tag", "存在重复的标签"},
}

func (t task) validate(b []byte) (configInfo, error) {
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
	wanted.binary, e = os.Stat(core)
	if e != nil {
		return wanted, e
	}
	return wanted, t.checkConfig(context.Background(), path, "")
}

// Drain excess output so a noisy core cannot fill tmpfs or block on its pipe.
type checkOutput []byte

func (out *checkOutput) Write(p []byte) (int, error) {
	*out = append(*out, p[:min(len(p), 65536-len(*out))]...)
	return len(p), nil
}

// The caller holds the check lock, including throughout core replacement
// and rollback. Never acquire the same lock again here.
func (t task) checkConfig(parent context.Context, path, stage string) error {
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	started := time.Now()
	title := ""
	switch stage {
	case "core-validate":
		title = "新核心配置检查"
	case "rollback-validate":
		title = "回滚核心配置检查"
	}
	ev := event{Stage: stage, Message: title + "通过", Level: "INFO"}
	if title != "" {
		defer func() {
			ev.Elapsed = time.Since(started).Milliseconds()
			ev.save("update")
		}()
	}
	var msg checkOutput
	cmd := exec.CommandContext(ctx, core, "-D", base+"/run", "-c", path, "check", "--disable-color")
	cmd.Env = append(os.Environ(), checkMarker)
	cmd.Stdout, cmd.Stderr = &msg, &msg
	cmd.WaitDelay = time.Second
	e := cmd.Run()
	if e != nil {
		ev.Level, ev.Kind, ev.Message = "ERROR", "execution", title+"执行失败"
		reason := "sing-box check 执行失败"
		if ctx.Err() != nil {
			ev.Kind, ev.Message = "timeout", title+"超时（90 秒）"
			reason = "sing-box check 超时（90 秒）"
		} else if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			code := cmd.ProcessState.ExitCode()
			ev.Kind, ev.Message, ev.Exit = "validation", title+"失败", &code
			reason = fmt.Sprintf("sing-box check 退出码 %d", code)
		}
		// Only extract known causes and numeric locations. Core stderr
		// can contain URLs, credentials and entire configuration values.
		for _, hint := range checkHints {
			if bytes.Contains(msg, []byte(hint.match)) {
				reason += "\n" + hint.label
			}
		}
		if pos := checkPosition.Find(msg); pos != nil {
			reason += "\n" + string(pos)
		}
		if title != "" {
			ev.Detail = reason
			recordCheckError(errors.New(ev.Message + "\n" + reason))
			return errors.New(ev.Message + "，请查看检查日志")
		}
		if len(msg) == 0 {
			msg = []byte(e.Error())
		}
		recordCheckError(errors.New(sanitize(string(msg))))
		return &subscriptionFailure{errors.New("sing-box check 失败，请查看检查日志"), reason + "\n可在「运行日志 → 配置检查 → 检查失败」查看详情。"}
	}
	if title != "" {
		// A successful rollback must leave the new core's failure intact.
		_ = write(tmp+"/check.log", stamp()+"\n"+ev.Message+"\n")
		return nil
	}
	detail := strings.TrimSpace(sanitize(string(msg)))
	if detail == "" {
		detail = "配置检查通过"
	}
	return write(tmp+"/check.log", stamp()+"\n"+detail+"\n")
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

const (
	processTimeout = 4 * time.Second
	startupWindow  = 900 * time.Millisecond
	reloadWindow   = 300 * time.Millisecond
)

func ready(expect process) (process, error) {
	start := time.Now()
	return waitReady(expect, managed, func() time.Duration { return time.Since(start) }, time.Sleep)
}

// Pin the first managed process. A procd replacement must never count
// towards the original instance's stability window.
func waitReady(expect process, current func() process, elapsed func() time.Duration, sleep func(time.Duration)) (process, error) {
	window := startupWindow
	if expect.pid != 0 {
		window = reloadWindow
	} else {
		delay := 25 * time.Millisecond
		for {
			expect = current()
			if expect.pid != 0 {
				break
			}
			remaining := processTimeout - elapsed()
			if remaining <= 0 {
				return process{}, errors.New("未发现托管核心进程，请检查 procd 和核心日志")
			}
			sleep(min(delay, remaining))
			delay = min(delay*2, 100*time.Millisecond)
		}
	}
	deadline := elapsed() + window
	for {
		if current() != expect {
			return process{}, fmt.Errorf("核心 PID %d 已退出或被替换", expect.pid)
		}
		remaining := deadline - elapsed()
		if remaining <= 0 {
			return expect, nil
		}
		sleep(min(remaining, 150*time.Millisecond))
	}
}
