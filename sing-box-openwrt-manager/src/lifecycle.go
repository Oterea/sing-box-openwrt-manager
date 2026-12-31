// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Only the service lock holder publishes transitions. A killed job cannot
// leave the dashboard busy forever: its lock is released by the kernel.
func phase(label string) {
	if err := write(tmp+"/phase", label); err != nil {
		logLine("无法记录操作阶段")
	}
	logLine(label)
}
func finishPhase() { os.Remove(tmp + "/phase") }
func currentPhase() string {
	label := text(tmp + "/phase")
	if label == "" {
		return ""
	}
	f, err := os.Open(tmp + "/service.lock")
	if err != nil {
		return ""
	}
	defer f.Close()
	if syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB) == syscall.EWOULDBLOCK {
		return label
	}
	return ""
}

func (p process) identity() string {
	if p.pid == 0 {
		return ""
	}
	return strconv.Itoa(p.pid) + "/" + p.start
}

type readiness struct {
	Instance string
	Targets  targets
}
type runtimeStatus struct {
	PID    int    `json:"pid"`
	Start  string `json:"start"`
	State  string `json:"state"`
	Detail string `json:"detail"`
}

func runtimeState() runtimeStatus {
	p := managed()
	state := runtimeStatus{PID: p.pid, Start: p.start, State: "stopped"}
	if label := currentPhase(); label != "" {
		state.State = "busy"
		state.Detail = label
		return state
	}
	if p.pid == 0 {
		if text(tmp+"/active") != "" || text(tmp+"/uncertain") != "" {
			state.State = "failed"
			state.Detail = "托管核心已退出或启动失败，请查看核心日志"
		}
		return state
	}
	state.State = "unhealthy"
	if text(tmp+"/uncertain") != "" || text(tmp+"/active") == "" {
		state.Detail = "运行状态未确认，请重启核心"
		return state
	}
	var r readiness
	if json.Unmarshal([]byte(text(tmp+"/health.json")), &r) != nil || r.Instance == "" || r.Targets.Ports == nil {
		state.Detail = "缺少就绪记录，请重启核心"
		return state
	}
	if err := r.Targets.probe(p.dir(), "/sys/class/net", nil); err != nil {
		state.Detail = err.Error()
		return state
	}
	if r.Instance != p.identity() {
		// procd can respawn the same configuration with a new pid. Do not
		// attribute the old instance's stability interval to its replacement.
		var uptime float64
		fmt.Sscan(text("/proc/uptime"), &uptime)
		ticks, err := strconv.ParseFloat(p.start, 64)
		if err != nil || uptime-ticks/100 < 5 {
			state.Detail = "核心已重新拉起，等待稳定"
			return state
		}
	}
	if managed() != p || text(tmp+"/uncertain") != "" {
		state.Detail = "检查期间核心发生变化"
		return state
	}
	state.State = "running"
	return state
}

// procd may remove the pidfile before reaping the child or leave an
// instance registered while a respawn timer is pending.
func registered() (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	data, err := exec.CommandContext(ctx, "ubus", "call", "service", "list", `{"name":"`+name+`"}`).Output()
	var services map[string]struct{ Instances map[string]json.RawMessage }
	if err != nil || json.Unmarshal(data, &services) != nil {
		return false, errors.New("无法确认 procd 实例状态")
	}
	_, ok := services[name].Instances["core"]
	return ok, nil
}

func halt(all bool) error {
	op := "halt"
	if all {
		op = "stop"
	}
	p := managed()
	stopErr := procd(op)
	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) {
		if managed().pid == 0 && (p.pid == 0 || processAt(p.pid) != p) {
			exists, err := registered()
			if err != nil {
				return err
			}
			if !exists {
				return nil
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("托管核心停止超时（PID %d），取消切换：%w", p.pid, errors.Join(errors.New("进程或 procd 实例仍存在"), stopErr))
}

// Only remove the manager's instance. Never signal another plugin's PID.
func launch(wanted targets, args []string) (process, error) {
	if err := checkForeign(process{}); err != nil {
		return process{}, err
	}
	if err := procd("launch", args...); err != nil {
		return process{}, fmt.Errorf("提交 procd 启动失败: %w", err)
	}
	return ready(wanted, process{}, nil)
}

func clearRuntime() {
	for _, f := range []string{"active", "health.json", "uncertain", "revision", "resources"} {
		os.Remove(tmp + "/" + f)
	}
}

// Dashboard downloads are optional. Inspect only known directories and
// never fetch a URL, log a credential, or block proxy readiness on them.
func dashboardNotice(info endpointInfo) {
	var missing []string
	for _, folder := range info.folders {
		if _, err := os.Stat(filepath.Join(base, "run", folder, "index.html")); os.IsNotExist(err) {
			missing = append(missing, folder)
		}
	}
	if len(missing) > 0 {
		logLine("未检测到默认目录下的面板首页 " + strings.Join(missing, "、") + "，可检查面板下载日志")
	}
}
