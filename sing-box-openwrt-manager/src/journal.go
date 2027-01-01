// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Each CLI process handles one action. Its workers share immutable context.
var journal struct {
	id, op    string
	limit     int64
	debug     bool
	initial   config
	configErr error
}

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
var secretField = regexp.MustCompile(`(?i)(authorization|cookie|password|passwd|token|secret|api[-_]?key|access[-_]?key)["']?\s*[:=]\s*[^\r\n]*`)

func sanitize(s string) string {
	s = secretURL.ReplaceAllString(s, "[地址已隐藏]")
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
	case op == "refresh":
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
	ev.Time = time.Now().Format(time.RFC3339Nano)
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
		b, _ := json.Marshal(ev)
		_ = publish(tmp+"/last-error.json", b)
	}
	if ev.Stage == "result" || ev.Stage == "index" || ev.Stage == "rollback" {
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
func notice(k, level, stage, msg string) { event{Level: level, Stage: stage, Message: msg}.save(k) }
func logLine(msg string) {
	level := "INFO"
	if contains(msg, "失败", "无效", "无法", "未检测", "回滚") {
		level = "WARN"
	}
	stage := "service"
	if strings.Contains(msg, "回滚") {
		stage = "rollback"
	}
	notice(category(journal.op), level, stage, msg)
}
func beginJournal(op, id string) {
	switch op {
	case "manager-check", "manager-upgrade", "core-install", "core-check", "core-save", "start", "stop", "restart", "boot", "check", "reload", "refresh", "save-profile", "tick", "client":
	default:
		op = "invalid"
	}
	journal.op, journal.id = op, id
	journal.initial, journal.configErr = readConfig()
	if c := journal.initial; journal.configErr == nil {
		journal.limit = int64(c.Main.number("log_kib", 512, 64, 4096)) * 1024
		journal.debug = c.Main["debug_log"] == "1"
	}
}
func finishJournal(msg string, err error, start time.Time) {
	if msg == "" && err == nil {
		return
	}
	level := "INFO"
	if err != nil {
		level = "ERROR"
	}
	ev := event{Level: level, Stage: "result", Message: msg, Elapsed: time.Since(start).Milliseconds()}
	if err != nil {
		// Keep the more specific command error when the enclosing action also fails.
		var prev event
		if json.Unmarshal([]byte(text(tmp+"/last-error.json")), &prev) == nil && prev.Job == journal.id && prev.Detail != "" {
			ev.Detail, ev.Kind, ev.Exit, ev.Attempt = prev.Stage+" · "+prev.Detail, prev.Kind, prev.Exit, prev.Attempt
			ev.FailedStage = prev.Stage
		}
	}
	ev.save(category(journal.op))
	if err != nil {
		_ = exec.Command("logger", "-t", name, fmt.Sprintf("job=%s action=%s failed", journal.id, journal.op)).Run()
	}
}
