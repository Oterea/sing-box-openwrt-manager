// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	name      = "sing-box-openwrt-manager"
	lib       = "/usr/share/" + name
	maxConfig = 8 << 20
)

var (
	base      = "/etc/" + name
	tmp       = "/tmp/" + name
	core      = "/usr/bin/sing-box"
	idPattern = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")
)

type options map[string]string
type config struct {
	Main options
	Subs map[string]options
}

func (o options) number(key string, fallback, low, high int) int {
	n, e := strconv.Atoi(o[key])
	if e != nil || n < low || n > high {
		return fallback
	}
	return n
}
func readConfig() (config, error) {
	var c config
	out, e := exec.Command("ucode", lib+"/config.uc").Output()
	if e != nil || json.Unmarshal(out, &c) != nil || c.Main == nil {
		return c, errors.New("无法读取 UCI 设置")
	}
	return c, nil
}

type task struct {
	c                   config
	dir, epoch, profile string
	snapshot            string // cache used while another updater owns the subscription lock
}

func (t task) work(file string) string { return filepath.Join(t.dir, file) }
func stamp() string                    { return time.Now().Format("2006-01-02 15:04:05") }
func prepare() error {
	for _, p := range []string{tmp, base, base + "/profiles", base + "/run", base + "/backups", base + "/subscriptions"} {
		if e := os.MkdirAll(p, 0700); e != nil {
			return e
		}
		if e := os.Chmod(p, 0700); e != nil {
			return e
		}
	}
	return nil
}
func requireCore() error {
	st, err := os.Stat(core)
	if os.IsNotExist(err) {
		return fmt.Errorf("未找到 sing-box 核心，请先安装 %s", core)
	}
	if err != nil || !st.Mode().IsRegular() || syscall.Access(core, 1) != nil {
		return fmt.Errorf("sing-box 核心不可执行，请检查 %s 的文件类型和执行权限", core)
	}
	return nil
}

// Only directories using this prefix participate in the lock protocol.
// Older instances may still be finishing a job during a package upgrade.
const workPrefix = "work.v2."

func run(op, id string) (string, error) {
	dir, e := os.MkdirTemp(tmp, workPrefix)
	if e != nil {
		return "", fmt.Errorf("任务初始化失败: %w", e)
	}
	owner, e := tryLockFile(dir)
	if e != nil {
		os.Remove(dir)
		return "", fmt.Errorf("无法锁定任务目录: %w", e)
	}
	defer owner.Close()
	defer os.RemoveAll(dir)
	t := task{dir: dir, epoch: text(tmp + "/stopped")}
	// Serialize manual transitions from the start of preparation. Stop is
	// independent so it can invalidate a download via the stopped epoch.
	switch op {
	case "start", "boot", "restart", "reload", "core-install":
		operation, err := lock("operation", -1)
		if err != nil {
			return "", fmt.Errorf("已有启停或更新任务，请稍后重试: %w", err)
		}
		defer operation.Close()
	}
	if op == "manager-check" || op == "manager-upgrade" {
		return t.managerUpdate(op, id)
	}
	if strings.HasPrefix(op, "core-") {
		return t.coreAction(op, id)
	}
	if op == "stop" || op == "start" || op == "restart" || op == "reload" {
		os.Remove(tmp + "/pending")
	}
	if op == "stop" {
		l, e := lock("service", 0)
		if e != nil {
			return "", e
		}
		defer l.Close()
		if e = write(tmp+"/stopped", dir); e != nil {
			return "", e
		}
		phase("正在停止核心")
		defer finishPhase()
		if e = halt(true); e != nil {
			return "", e
		}
		clearRuntime()
		return "已停止", nil
	}
	if op == "boot" {
		if os.Remove(tmp+"/pending") != nil {
			return "", nil
		}
	}
	if journal.id != "" {
		t.c, e = journal.initial, journal.configErr
	} else {
		t.c, e = readConfig()
	}
	if e != nil {
		return "", e
	}
	t.profile = t.c.Main["profile"]
	switch op {
	case "boot":
		if t.c.Main["enabled"] != "1" {
			return "", nil
		}
	case "start", "restart", "reload", "check":
	case "tick", "refresh":
		return t.tasks(op, id)
	default:
		return "", errors.New("未知操作")
	}
	if err := requireCore(); err != nil {
		recordCheckError(err)
		return "", err
	}
	return t.selected(op)
}
func main() {
	syscall.Umask(0077)
	if len(os.Args) < 2 {
		os.Exit(2)
	}
	args := os.Args[1:]
	if len(args) == 2 && args[0] == "inspect" {
		b, err := readSmall(args[1])
		if err == nil {
			_, err = inspect(b, "inbound")
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	token := ""
	if args[0] == "job" {
		if len(args) < 3 || !idPattern.MatchString(args[1]) {
			os.Exit(2)
		}
		token = args[1]
		args = args[2:]
	}
	if token == "" && args[0] == "runtime-status" {
		json.NewEncoder(os.Stdout).Encode(runtimeState())
		return
	}
	if token == "" && args[0] == "manager-info" {
		versions, err := installedPair()
		if err != nil {
			os.Exit(1)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]string{"manager": versions.manager, "luci": versions.luci})
		return
	}
	if token == "" && args[0] == "core-info" {
		json.NewEncoder(os.Stdout).Encode(coreState())
		return
	}
	if err := prepare(); err != nil {
		if token != "" {
			write(tmp+"/job."+token, "1\n任务初始化失败，请检查配置目录及可用空间\n")
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if token == "" && rpcCommand(args) {
		return
	}
	if token != "" {
		if write(tmp+"/job."+token, runningJob("")) != nil {
			os.Exit(1)
		}
	}
	id := ""
	if len(args) > 1 {
		id = args[1]
	}
	setLocalZone()
	jobID := token
	if jobID == "" {
		jobID = fmt.Sprintf("%x-%x", time.Now().UnixMilli(), os.Getpid())
	}
	beginJournal(args[0], jobID)
	journal.background = token != ""
	started := time.Now()
	if args[0] != "tick" {
		notice(category(args[0]), "INFO", "start", "开始执行 "+journal.op)
	}
	msg, e := run(args[0], id)
	rc := 0
	if e != nil {
		rc = 1
		msg = sanitize(e.Error())
	}
	finishJournal(msg, e, started)
	if msg != "" {
		fmt.Println(msg)
	}
	if token != "" {
		saveJobResult(token, rc, msg)
	}
	os.Exit(rc)
}

func saveJobResult(token string, rc int, msg string) {
	result := fmt.Sprintf("%d\n%s\n", rc, strings.ReplaceAll(msg, "\n", " "))
	if err := write(tmp+"/job."+token, result); err != nil {
		// The operation already finished. Its exit code and original journal
		// result must survive a failure to publish the reply to rpcd.
		warnStatusWrite(category(journal.op), "job-status", "任务结果保存失败，请检查临时目录空间和权限", err)
	}
}
