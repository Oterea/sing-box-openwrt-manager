package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"

	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var expression = regexp.MustCompile(`^(\*|[0-9]+)(?:-([0-9]+))?(?:/([0-9]+))?$`)

func matches(field string, n, lo, hi int, sunday bool) (bool, error) {
	hit := false
	for _, term := range strings.Split(field, ",") {
		m := expression.FindStringSubmatch(term)
		if m == nil || m[1] == "*" && m[2] != "" {
			return false, errors.New("无效的 Cron 字段")
		}
		start, end, step := lo, hi, 1
		if m[1] != "*" {
			start, _ = strconv.Atoi(m[1])
			if m[3] == "" {
				end = start
			}
		}
		if m[2] != "" {
			end, _ = strconv.Atoi(m[2])
		}
		if m[3] != "" {
			step, _ = strconv.Atoi(m[3])
		}
		if start < lo || end > hi || end < start || step < 1 {
			return false, errors.New("Cron 数值超出范围")
		}
		if n >= start && n <= end && (n-start)%step == 0 || sunday && n == 0 && end == 7 && (7-start)%step == 0 {
			hit = true
		}
	}
	return hit, nil
}
func due(o options, key string, now time.Time) bool {
	spec := o[key+"_cron"]
	if spec == "" {
		return key != "clear" && o[key+"_at"] == now.Format("15:04")
	}
	fields := strings.Fields(spec)
	if len(fields) != 5 {
		logLine(key + " Cron 表达式无效")
		return false
	}
	var ok [5]bool
	for i, n := range []int{now.Minute(), now.Hour(), now.Day(), int(now.Month()), int(now.Weekday())} {
		match, e := matches(fields[i], n, []int{0, 0, 1, 1, 0}[i], []int{59, 23, 31, 12, 7}[i], i == 4)
		if e != nil {
			logLine(key + " Cron 表达式无效")
			return false
		}
		ok[i] = match
	}
	day := ok[2] && ok[4]
	if !strings.HasPrefix(fields[2], "*") && !strings.HasPrefix(fields[4], "*") {
		day = ok[2] || ok[4]
	}
	return ok[0] && ok[1] && ok[3] && day
}
func sweep(c options, now time.Time) {
	clear := due(c, "clear", now)
	size := int64(c.number("log_kib", 512, 64, 4096)) * 1024
	if l, err := lock("journal", 0); err == nil {
		for _, k := range []string{"app", "core", "subscription", "update"} {
			path := tmp + "/" + k + ".log"
			if clear {
				_ = os.Truncate(path, 0)
				_ = os.Remove(path + ".1")
			} else {
				rotate(path, logLimit(k, size))
			}
		}
		if clear {
			_ = os.Truncate(tmp+"/check.log", 0)
		}
		l.Close()
	}
	entries, _ := os.ReadDir(tmp)
	for _, f := range entries {
		path := tmp + "/" + f.Name()
		if f.IsDir() && strings.HasPrefix(f.Name(), workPrefix) {
			if st, err := f.Info(); err == nil && now.Sub(st.ModTime()) > time.Hour {
				sweepWork(path)
			}
			continue
		}
		if !f.Type().IsRegular() {
			continue
		}
		if strings.HasPrefix(f.Name(), "job.") || strings.HasPrefix(f.Name(), "upload.") {
			if st, e := f.Info(); e == nil && now.Sub(st.ModTime()) > time.Hour {
				if strings.HasPrefix(f.Name(), "job.") && runningJobAlive(path) {
					continue
				}
				os.Remove(path)
			}
		}
	}
}

// Age only limits how often we probe. The kernel releases this lock on exit.
func sweepWork(path string) {
	owner, err := tryLockFile(path)
	if err != nil {
		return
	}
	defer owner.Close()
	keep, err := os.ReadFile(path + "/recovery")
	if os.IsNotExist(err) {
		_ = os.RemoveAll(path)
		return
	}
	if err != nil || (string(keep) != "old" && string(keep) != "new") {
		return // Unknown recovery state. Never discard a possible backup.
	}
	entries, err := owner.ReadDir(-1)
	if err != nil {
		return
	}
	for _, entry := range entries {
		switch entry.Name() {
		case "recovery", "previous", string(keep):
			continue
		}
		if err := os.RemoveAll(path + "/" + entry.Name()); err != nil {
			return
		}
	}
	// Preserve each interrupted upgrade separately, without clobbering a
	// prior recovery-core or reprocessing its backup every minute.
	saved := tmp + "/recovery." + strings.TrimPrefix(path, tmp+"/"+workPrefix)
	if os.Rename(path, saved) == nil {
		notice("update", "WARN", "cleanup", "核心更新中断，已保留恢复文件于 "+saved)
	}
}

// OpenWrt uses POSIX TZ strings that are not understood by Go on all images.
func setLocalZone() {
	b, err := exec.Command("date", "+%z").Output()
	if err == nil {
		if zone, err := time.Parse("-0700", strings.TrimSpace(string(b))); err == nil {
			_, offset := zone.Zone()
			time.Local = time.FixedZone("OpenWrt", offset)
		}
	}
}
func (t task) tasks(op, filter string) (string, error) {
	now := time.Now()

	var errs []error
	combined := ""
	if op == "tick" {
		sweep(t.c.Main, now)
		if managed().pid == 0 {
			return "", nil
		}
		if due(t.c.Main, "restart", now) {
			var err error
			var detail string
			id, isSub := strings.CutPrefix(t.profile, "subscription:")
			if isSub && due(t.c.Subs[id], "update", now) {
				combined = id
				detail, err = t.subscription(id, "scheduled")
			} else {
				detail, err = t.selected("restart")
			}
			if err != nil {
				errs = append(errs, err)
			} else {
				logLine("定时重启完成，" + detail)
			}
		}
	}
	var ids []string
	for id, o := range t.c.Subs {
		if id != combined && (filter == "" || id == filter) && (op != "tick" || due(o, "update", now)) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 && op != "tick" {
		return "", errors.New("无匹配的订阅")
	}
	var wg sync.WaitGroup
	failures := make([]error, len(ids))
	messages := make([]string, len(ids))
	jobs := make(chan int)
	for i := 0; i < min(2, len(ids)); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				sub := t
				dir, e := os.MkdirTemp(t.dir, "sub.")
				label := t.c.Subs[ids[i]]["label"]
				if label == "" {
					label = ids[i]
				}
				if e != nil {
					failures[i] = fmt.Errorf("%s: %w", label, e)
					event{Level: "ERROR", Stage: "准备订阅", Kind: "subscription", Message: label + " · 无法创建临时目录", Detail: failureDetail("准备订阅", e)}.save("subscription")
					continue
				}
				sub.dir = dir
				messages[i], e = sub.subscription(ids[i], "refresh")
				if e != nil {
					if strings.HasPrefix(e.Error(), label+" ") {
						failures[i] = e
					} else {
						failures[i] = fmt.Errorf("%s: %w", label, e)
					}
				}
			}
		}()
	}
	for i := range ids {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	return taskSummary(t.profile, ids, messages, failures, errs)
}

// A batch has no single failed stage. Each worker journals its own failure.
type batchFailure struct {
	error
	summary string
}

func taskSummary(profile string, ids, messages []string, failures, errs []error) (string, error) {
	var parts []string
	failed := 0
	for _, err := range failures {
		if err != nil {
			failed++
		}
	}
	summary := ""
	if len(ids) > 0 {
		summary = fmt.Sprintf("已更新 %d 个订阅", len(ids)-failed)
		if failed > 0 {
			summary += fmt.Sprintf("，失败 %d 个", failed)
		}
		parts = append(parts, summary)
		for i, msg := range messages {
			if msg != "" && (profile == "subscription:"+ids[i] || strings.HasSuffix(msg, subscriptionStatusWarning)) {
				parts = append(parts, msg)
			}
		}
	}
	for _, err := range append(errs, failures...) {
		if err != nil {
			parts = append(parts, strings.ReplaceAll(err.Error(), "\n", " "))
		}
	}
	result := strings.Join(parts, "；")
	if failed > 0 || len(errs) > 0 {
		err := errors.New(result)
		if len(ids)+len(errs) > 1 {
			// The CLI still returns all causes. The journal already has a
			// separate entry for each subscription.
			for _, other := range errs {
				summary += "；" + other.Error()
			}
			return "", batchFailure{err, summary}
		}
		return "", err
	}
	return result, nil
}
