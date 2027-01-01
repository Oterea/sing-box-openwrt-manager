// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// Each CLI process handles one action. Its workers share immutable context.
var journal struct {
	id, op     string
	background bool
	limit      int64
	debug      bool
	initial    config
	configErr  error
}

// Do not read another task's last-error.json to build this job's result.
var taskFailure atomic.Pointer[event]

type event struct {
	Time        string `json:"time"`
	Level       string `json:"level"`
	Job         string `json:"job,omitempty"`
	Op          string `json:"op,omitempty"`
	FailedStage string `json:"failed_stage,omitempty"`
	Stage       string `json:"stage"`
	Message     string `json:"message"`
	Detail      string `json:"detail,omitempty"`
	Elapsed     int64  `json:"ms,omitempty"`
	Attempt     int    `json:"attempt,omitempty"`
	Exit        *int   `json:"exit,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Version     string `json:"version,omitempty"`
}

var secretURL = regexp.MustCompile(`(?i)[a-z][a-z0-9+.-]*://[^\s"']+`)
var bearer = regexp.MustCompile(`(?i)\bbearer[ \t]+[^\s,;"]+`)
var secretField = regexp.MustCompile(`(?i)(authorization|cookie|password|passwd|token|secret|api[-_]?key|access[-_]?key)["']?\s*[:=]\s*[^\r\n]*`)

func sanitize(s string) string {
	s = secretURL.ReplaceAllString(s, "[地址已隐藏]")
	s = bearer.ReplaceAllString(s, "Bearer [已隐藏]")
	s = secretField.ReplaceAllString(s, "$1=[已隐藏]")
	if len(s) > 4096 {
		s = "…" + s[len(s)-4096:]
	}
	return strings.ToValidUTF8(s, "?")
}
func category(op string) string {
	switch {
	case strings.HasPrefix(op, "manager-"), strings.HasPrefix(op, "core-"):
		return "update"
	case op == "refresh" || strings.HasPrefix(op, "subscription-"):
		return "subscription"
	}
	return "app"
}
func logLimit(k string, limit int64) int64 {
	if limit == 0 {
		limit = 512 << 10
	}
	switch k {
	case "core":
		return limit * 2
	case "update", "subscription":
		return limit / 2
	}
	return limit
}

// Keep core.log's inode: procd redirects to an open append descriptor.
func rotate(path string, limit int64) {
	st, err := os.Stat(path)
	if err != nil || st.Size() == 0 || st.Size() < limit {
		return
	}
	if path != tmp+"/core.log" {
		_ = os.Rename(path, path+".1")
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	b, err := io.ReadAll(io.NewSectionReader(f, max(0, st.Size()-limit), limit))
	if err == nil && publish(path+".1", b) == nil {
		_ = os.Truncate(path, 0)
	}
}
func (ev event) save(channel string) {
	if ev.Level == "DEBUG" && !journal.debug {
		return
	}
	if ev.Level == "ERROR" && ev.Kind == "" {
		ev.Kind = "operation"
	}
	ev.Time = time.Now().Format(time.RFC3339)
	ev.Job, ev.Op = journal.id, journal.op
	ev.Message, ev.Detail = sanitize(ev.Message), sanitize(ev.Detail)
	data, _ := json.Marshal(ev)
	data = append(data, '\n')
	l, err := lock("journal", 0)
	if err != nil {
		return
	}
	defer l.Close()
	appendLog := func(k string) {
		// The worker already logged the exact failure. Still publish the
		// result metadata below for diagnostics and the last-error RPC.
		if ev.Stage == "result" && ev.Kind == "subscription" {
			return
		}
		path := tmp + "/" + k + ".log"
		rotate(path, logLimit(k, journal.limit)-int64(len(data)))
		f, e := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if e == nil {
			_, _ = f.Write(data)
			f.Close()
		}
	}
	if channel != "app" {
		appendLog(channel)
	}
	// The application view is a concise timeline. Keep command output in its own channel.
	if ev.Detail != "" && channel != "app" && ev.Level != "ERROR" {
		brief := ev
		brief.Detail = ""
		data, _ = json.Marshal(brief)
		data = append(data, '\n')
	}
	appendLog("app")
	if ev.Level == "ERROR" {
		taskFailure.Store(&ev)
		b, _ := json.Marshal(ev)
		_ = publish(tmp+"/last-error.json", b)
	}
	if ev.Stage == "result" || ev.Stage == "index" || ev.Stage == "rollback" || ev.Stage == "repair" {
		summary := ev
		summary.Message = ""
		summary.Detail = ""
		b, _ := json.Marshal(summary)
		path := tmp + "/last-" + ev.Stage
		if ev.Stage != "rollback" {
			path += "-" + ev.Op
		}
		_ = publish(path+".json", b)
	}
}

// Only fixed messages may be exposed by the read-only job status RPC.
func progress(stage, message string) {
	if journal.background {
		_ = write(tmp+"/job."+journal.id, runningJob(message))
	}
	notice("update", "DEBUG", stage, message)
}
func notice(k, level, stage, msg string) { event{Level: level, Stage: stage, Message: msg}.save(k) }

// A full tmpfs can prevent both status and journal writes. Also notify syslog
// using fixed identifiers and errno only, never the path or operation output.
func warnStatusWrite(channel, stage, message string, err error) {
	ev := event{Level: "WARN", Stage: stage, Kind: "storage", Message: message}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		ev.Detail = errno.Error()
	}
	ev.save(channel)
	_ = exec.Command("logger", "-t", name, fmt.Sprintf("job=%s action=%s stage=%s write failed errno=%d", journal.id, journal.op, stage, errno)).Run()
}

func logLine(msg string) {
	level := "INFO"
	if contains(msg, "失败", "无效", "无法", "未检测", "回滚") {
		level = "WARN"
	}
	stage := "service"
	if strings.Contains(msg, "回滚") {
		stage = "rollback-start"
	}
	notice(category(journal.op), level, stage, msg)
}
func beginJournal(op, id string) {
	switch op {
	case "profile-delete", "select-profile", "subscription-add", "subscription-edit", "subscription-delete", "settings", "manager-check", "manager-upgrade", "core-install", "core-check", "core-save", "start", "stop", "restart", "boot", "check", "reload", "refresh", "save-profile", "tick", "client":
	default:
		op = "invalid"
	}
	taskFailure.Store(nil)
	journal.op, journal.id = op, id
	journal.initial, journal.configErr = readConfig()
	if c := journal.initial; journal.configErr == nil {
		journal.limit = int64(c.Main.number("log_kib", 512, 64, 4096)) * 1024
		journal.debug = c.Main["debug_log"] == "1"
	}
}
func classify(err error) string {
	m := strings.ToLower(err.Error())
	switch {
	case contains(m, "timeout", "超时", "deadline"):
		return "timeout"
	case contains(m, "签名", "公钥"):
		return "signature"
	case contains(m, "版本", "架构"):
		return "version"
	case contains(m, "下载", "网络"):
		return "download"
	case contains(m, "配置", "校验", "check"):
		return "validation"
	case contains(m, "服务", "核心", "进程"):
		return "service"
	case contains(m, "正忙", "正在执行"):
		return "busy"
	}
	return "operation"
}

func finishJournal(msg string, err error, start time.Time) {
	if msg == "" && err == nil {
		return
	}
	level := "INFO"
	if contains(msg, "失败", "已恢复", "使用上次健康配置") {
		level = "WARN"
	}
	if err != nil {
		level = "ERROR"
	}
	ev := event{Level: level, Stage: "result", Message: msg, Elapsed: time.Since(start).Milliseconds()}
	if err == nil && journal.op == "manager-check" && managerVersion.MatchString(msg) {
		ev.Message = "发现新版本 " + msg
		ev.Version = msg
	}
	if err != nil {
		ev.Kind = classify(err)
		// Keep the more specific command error when the enclosing action also fails.
		if batch, ok := err.(batchFailure); ok {
			ev.Kind, ev.Message = "batch", batch.summary
		} else if prev := taskFailure.Load(); prev != nil && prev.Job == journal.id && prev.Stage != "result" {
			ev.Detail, ev.Kind, ev.Exit, ev.Attempt = prev.Detail, prev.Kind, prev.Exit, prev.Attempt
			ev.FailedStage = prev.Stage
			if prev.FailedStage != "" {
				ev.FailedStage = prev.FailedStage
			}
		}
	}
	ev.save(category(journal.op))
	if err != nil {
		_ = exec.Command("logger", "-t", name, fmt.Sprintf("job=%s action=%s failed", journal.id, journal.op)).Run()
	}
}

// The CLI accepts only fixed event codes from rpcd. No caller-provided text
// or credentials belong in either the journal or the system log.
func clientEvent(code, id, source string) bool {
	messages := map[string]string{
		"submit":    "提交任务时连接中断，结果未确认",
		"poll":      "无法获取任务结果，请核对实际状态和日志",
		"timeout":   "等待任务结果超时",
		"reconnect": "查询任务时连接中断，现已恢复",
	}
	op, level, msg := "client", "WARN", messages[code]
	// The supplied action only selects a fixed log destination.
	channel := category(source)
	if msg == "" {
		action, ok := strings.CutSuffix(code, "-ok")
		if !ok {
			action, _ = strings.CutSuffix(code, "-failed")
		}
		title := map[string]string{"profile-delete": "删除本地配置", "select-profile": "保存配置选择", "subscription-add": "添加订阅", "subscription-edit": "修改订阅", "subscription-delete": "删除订阅"}[action]
		if title == "" {
			return false
		}
		op = action
		channel = category(op)
		level, msg = "INFO", title+"成功"
		if !ok {
			level, msg = "ERROR", title+"失败"
		}
	}
	setLocalZone()
	if id == "" {
		id = fmt.Sprintf("%x-%x", time.Now().UnixMilli(), os.Getpid())
	}
	if !idPattern.MatchString(id) {
		return false
	}
	beginJournal(op, id)
	notice(channel, level, "rpc", msg)
	return true
}
