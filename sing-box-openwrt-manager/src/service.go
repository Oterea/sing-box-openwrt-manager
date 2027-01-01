package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func resources(c options) ([]string, error) {
	var args []string
	if n := c.number("memory_mib", 0, 16, 4096); n > 0 {
		args = append(args, fmt.Sprintf("GOMEMLIMIT=%dMiB", n))
	}
	if n := c.number("cpus", 0, 1, 256); n > 0 {
		args = append(args, fmt.Sprintf("GOMAXPROCS=%d", n))
	}
	for _, key := range []string{"nofile", "nproc", "as", "data", "stack"} {
		soft, hard := c["rlimit_"+key+"_soft"], c["rlimit_"+key+"_hard"]
		if soft == "" && hard == "" {
			continue
		}
		maxValue := int64(2147483647)
		if key == "nofile" {
			maxValue, _ = strconv.ParseInt(text("/proc/sys/fs/nr_open"), 10, 64)
			if maxValue < 1 {
				maxValue = 1048576
			}
		}
		value := func(v string) int64 {
			if v == "unlimited" && key != "nofile" {
				return -1
			}
			n, e := strconv.ParseInt(v, 10, 64)
			if e != nil || n < 1 || n > maxValue {
				return 0
			}
			if key != "nofile" && key != "nproc" {
				n *= 1024
			}
			return n
		}
		a, b := value(soft), value(hard)
		if a == 0 || hard != "" && (b == 0 || b > 0 && (a < 0 || b < a)) {
			return nil, fmt.Errorf("%s 资源限制无效", key)
		}
		pair := strconv.FormatInt(a, 10)
		if a < 0 {
			pair = "unlimited"
		} else if hard != "" {
			pair += " " + strconv.FormatInt(b, 10)
		}
		args = append(args, key+"="+pair)
	}
	return args, nil
}
func procd(op string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, lib+"/procd.sh", append([]string{op}, args...)...)
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

type candidate struct {
	data    []byte
	checked configInfo
	key     string
	cache   staged
}

var errRecovered = errors.New("冷启动失败，已恢复原服务")

func (t task) selected(op string) (string, error) {
	kind, id, _ := strings.Cut(t.profile, ":")
	if !idPattern.MatchString(id) {
		return "", errors.New("请先选择配置")
	}
	var msg, key string
	var err error
	if kind == "subscription" {
		key = source(t.c.Subs[id])
		msg, err = t.subscription(id, op)
	} else if kind == "file" {
		var data []byte
		data, err = readSmall(base + "/profiles/" + id + ".json")
		if err == nil {
			msg, err = t.apply(op, candidate{data: data})
		}
	} else {
		return "", errors.New("配置类型无效")
	}
	if errors.Is(err, errRecovered) {
		return errRecovered.Error(), nil
	}
	if err == nil || (op != "boot" && op != "start") || text(t.work("switched")) != "" {
		return msg, err
	}
	data, e := readSmall(base + "/run/config.json")
	if e != nil || text(base+"/run/verified") != identity(t.profile, key, data) {
		return "", err
	}
	if _, e = t.apply("recover", candidate{data: data, key: key}); e != nil {
		event{Level: "ERROR", Stage: "rollback", Message: "上次健康配置恢复失败", Detail: e.Error(), Kind: "service"}.save(category(journal.op))
		return "", err
	}
	notice(category(journal.op), "INFO", "rollback", "已恢复上次健康配置")
	return "冷启动使用上次健康配置", nil
}
func identity(profile, key string, b []byte) string { return profile + " " + key + " " + digest(b) }
func (t task) apply(op string, c candidate) (string, error) {
	if c.checked.binary == nil {
		var e error
		c.checked, e = t.validate(c.data)
		if e != nil {
			return "", e
		}
	}
	if op == "check" {
		return "配置检查通过", nil
	}
	l, e := lock("service", -1)
	if e != nil {
		return "", e
	}
	defer l.Close()
	defer finishPhase()
	if t.epoch != text(tmp+"/stopped") {
		return "", errors.New("操作期间已请求停止，取消切换")
	}
	live, e := readConfig()
	if e != nil {
		return "", e
	}
	if live.Main["profile"] != t.profile || live.Main["policy"] != t.c.Main["policy"] {
		return "", errors.New("配置选择或检查策略已变更")
	}
	if c.key != "" {
		sub := live.Subs[strings.TrimPrefix(t.profile, "subscription:")]
		if source(sub) != c.key {
			return "", errors.New("订阅来源已变更")
		}
		if t.snapshot != "" && !same(t.snapshot, c.data) {
			return "", errors.New("等待期间缓存已更新，请重新应用")
		}
		if op == "apply" && (sub["auto_apply"] != "1" || managed().pid == 0) {
			return "仅更新缓存", c.cache.commit()
		}
	} else if op != "recover" && !same(base+"/profiles/"+strings.TrimPrefix(t.profile, "file:")+".json", c.data) {
		return "", errors.New("候选文件已被修改")
	}
	st, err := os.Stat(core)
	if err != nil || !os.SameFile(st, c.checked.binary) || st.ModTime() != c.checked.binary.ModTime() {
		return "", errors.New("校验后核心已变化，请重新执行")
	}
	t.c = live
	return t.deploy(op, c)
}

func (t task) deploy(op string, c candidate) (string, error) {
	file := base + "/run/config.json"
	backup := base + "/backups/previous.json"
	p := managed()
	if err := checkForeign(p); err != nil {
		return "", err
	}
	if op == "recover" && (p.pid > 0 || !same(file, c.data) || text(base+"/run/verified") != identity(t.profile, c.key, c.data)) {
		return "", errors.New("无法确认运行副本")
	}
	args, e := resources(t.c.Main)
	if e != nil {
		return "", e
	}
	var prior []string
	json.Unmarshal([]byte(text(tmp+"/resources")), &prior)
	previous := text(tmp + "/active")
	changed := !same(file, c.data)
	uncertain := text(tmp+"/uncertain") != ""
	if !changed && p.pid > 0 && op != "restart" && !uncertain {
		if state := runtimeState(); state.State != "running" || managed() != p {
			return "", errors.New("当前核心运行状态未确认，请重启")
		}
		if e = c.cache.commit(); e != nil {
			return "", e
		}
		msg := "配置未变化，跳过重启"
		if !slices.Equal(args, prior) {
			msg = "配置未变化，资源参数请重启生效"
		}
		return msg + t.recordState(t.profile, identity(t.profile, c.key, c.data), prior, false, c.checked, p), nil
	}
	next, e := stage(file, c.data)
	if e != nil {
		return "", e
	}
	defer next.discard()
	var before []byte
	if changed {
		before, e = readSmall(file)
		if e != nil && !os.IsNotExist(e) {
			return "", e
		}
		if len(before) > 0 {
			if e = publish(backup, before); e != nil {
				return "", e
			}
		}
	}
	cold := changed && len(before) > 0 && (op == "boot" || op == "start") && text(base+"/run/verified") == identity(t.profile, c.key, before)
	hot := p.pid > 0 && changed && !uncertain && (op == "reload" || op == "apply") && t.c.Main["fast_reload"] == "1" && slices.Equal(args, prior)
	// A download or lock wait can outlive a core removal. Check before stopping the live instance.
	if err := requireCore(); err != nil {
		return "", err
	}
	label := "正在启动核心"
	if hot {
		label = "正在重载核心"
	} else if p.pid != 0 {
		label = "正在重启核心"
	}
	phase(label)
	if e = write(t.work("switched"), "1"); e != nil {
		return "", e
	}
	if e = write(tmp+"/uncertain", "1"); e != nil {
		return "", e
	}
	if !hot && (p.pid != 0 || uncertain || previous != "" || text(tmp+"/revision") != "") {
		if e = halt(false); e != nil {
			return "", e
		}
	}
	os.Remove(tmp + "/active")
	var confirmed process
	e = next.commit()
	if e == nil {
		if hot {
			if managed() != p {
				e = errors.New("重载前 PID 变化")
			} else {
				e = syscall.Kill(p.pid, syscall.SIGHUP)
			}
			if e == nil {
				confirmed, e = ready(p)
			}
		} else {
			confirmed, e = launch(args)
		}
		if e == nil && managed() != confirmed {
			e = errors.New("提交配置前核心已退出")
		}
		if e == nil {
			e = c.cache.commit()
		}
		if e == nil {
			display := t.profile
			if id, ok := strings.CutPrefix(t.profile, "subscription:"); ok && t.c.Subs[id]["label"] != "" {
				display = t.c.Subs[id]["label"]
			}
			msg := "已启动 " + display
			if hot {
				msg = "已快速重载 " + display
			}
			return msg + t.recordState(t.profile, identity(t.profile, c.key, c.data), args, true, c.checked, confirmed), nil
		}
		if stopErr := halt(false); stopErr != nil {
			return "", fmt.Errorf("%w，无法停止新实例", e)
		}
		if changed {
			if len(before) == 0 {
				os.Remove(file)
			} else if err := publish(file, before); err != nil {
				return "", fmt.Errorf("恢复运行副本失败: %w", err)
			}
		}
	} else if hot {
		write(tmp+"/active", previous)
		os.Remove(tmp + "/uncertain")
		return "", e
	}
	if p.pid > 0 || cold {
		phase("正在回滚运行配置")
		if !changed {
			before = c.data
		}
		if p.pid == 0 {
			previous = t.profile
			prior = args
		}
		var wanted configInfo
		var err error
		if p.pid == 0 {
			wanted, err = t.validate(before)
		} else {
			wanted, err = inspect(before, "basic")
		}
		if err == nil {
			confirmed, err = launch(prior)
		}
		if err == nil {
			warning := t.recordState(previous, "", prior, true, wanted, confirmed)
			notice(category(journal.op), "INFO", "rollback", "已恢复原运行配置和服务"+warning)
			if warning != "" {
				if cold && p.pid == 0 {
					return errRecovered.Error() + warning, nil
				}
				return "", fmt.Errorf("%w，已恢复原服务%s", e, warning)
			}
			if cold && p.pid == 0 {
				return "", errRecovered
			}
			return "", fmt.Errorf("%w，已恢复原服务", e)
		}
		event{Level: "ERROR", Stage: "rollback", Message: "原运行配置启动失败", Kind: "service", Detail: err.Error()}.save(category(journal.op))
		e = fmt.Errorf("%w，回滚启动失败: %v", e, err)
	}
	if err := halt(true); err != nil {
		return "", fmt.Errorf("%w，清理失败: %v", e, err)
	}
	os.Remove(tmp + "/active")
	return "", fmt.Errorf("%w，服务未能恢复", e)
}

// Keep the recovery marker until all critical metadata has been published.
// A healthy core must not be torn down because the filesystem is full.
func (t task) recordState(profile, verified string, args []string, switched bool, wanted configInfo, confirmed process) string {
	wanted.info.save()
	var err error
	if switched {
		b, _ := json.Marshal(args)
		err = errors.Join(write(tmp+"/resources", string(b)), write(tmp+"/revision", t.dir))
	}
	if err == nil {
		snapshot, _ := json.Marshal(readiness{Instance: confirmed.identity()})
		err = publish(tmp+"/health.json", snapshot)
	}
	if err == nil && switched {
		dashboardNotice(wanted.info)
	}
	if err == nil {
		err = write(tmp+"/active", profile)
	}
	if err == nil && verified != "" {
		err = write(base+"/run/verified", verified)
	}
	if err == nil && switched {
		err = os.Remove(tmp + "/uncertain")
	}
	if err != nil {
		write(tmp+"/uncertain", "1")
		logLine("运行状态保存失败 " + err.Error())
		return "，警告：运行状态保存失败，请检查存储空间并重启"
	}
	return ""
}
