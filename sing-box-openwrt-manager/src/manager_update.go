// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

const luciName = "luci-app-" + name

var managerVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+-r[0-9]+$`)

type pair struct{ manager, luci string }

func (p pair) String() string { return "Manager " + p.manager + " · LuCI " + p.luci }
func parsePair(data, arch string) (pair, error) {
	var p pair
	for _, line := range strings.Split(data, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 {
			continue
		}
		for _, pkg := range []string{name, luciName} {
			v, ok := strings.CutPrefix(f[0], pkg+"-")
			if !ok {
				continue
			}
			dst, want := &p.manager, arch
			if pkg == luciName {
				dst, want = &p.luci, "noarch"
			}
			if !managerVersion.MatchString(v) || (*dst != "" && *dst != v) || arch != "" && (len(f) < 2 || f[1] != want) {
				return p, errors.New("管理器软件包版本或架构异常")
			}
			*dst = v
		}
	}
	if p.manager == "" || p.luci == "" {
		return p, errors.New("缺少 Manager 或 LuCI 软件包")
	}
	return p, nil
}

func (t task) localAPK(stage string, args ...string) (string, error) {
	return apkCommand(stage, managerAPK, append([]string{"--no-network", "--keys-dir", t.work("keys"), "--repositories-file", t.work("repos")}, args...)...)
}
func installedPair() (pair, error) {
	data, e := apkCommand("installed", managerAPK, "--repositories-file", "/dev/null", "info", "-e", "-v", name, luciName)
	if e != nil {
		return pair{}, e
	}
	return parsePair(data, "")
}

func managerOrigin(arch, feeds string) string {
	suffix := "/openwrt-25.12/" + arch
	primary := "https://sing-box-openwrt-manager.pages.dev" + suffix
	mirror := "https://oterea.github.io/sing-box-openwrt-manager" + suffix
	for _, line := range strings.Split(feeds, "\n") {
		switch strings.TrimSpace(line) {
		case mirror + "/packages.adb":
			return mirror
		case primary + "/packages.adb":
			return primary
		}
	}
	return primary
}

// A single signed index and both files form a local repository. The package
// solver never refreshes unrelated feeds or pins local file hashes in world.
func (t task) managerUpdate(op, target string) (string, error) {
	guard, err := lock("manager-update", -1)
	if err != nil {
		return "", errors.New("管理器更新任务正在执行")
	}
	defer guard.Close()
	install := op == "manager-upgrade"
	if install && !managerVersion.MatchString(target) {
		return "", errors.New("请先检查更新并确认目标版本")
	}
	arch := releaseField(text("/etc/openwrt_release"), "DISTRIB_ARCH")
	if !idPattern.MatchString(arch) {
		return "", errors.New("无法识别设备架构")
	}
	origin := managerOrigin(arch, text(feedList))
	key, err := os.ReadFile("/etc/apk/keys/" + name + ".pem")
	if err != nil || len(key) == 0 {
		return "", errors.New("缺少 Manager 软件源公钥，请重新配置软件源")
	}
	if err = os.Mkdir(t.work("keys"), 0700); err != nil {
		return "", err
	}
	if err = publish(t.work("keys/"+name+".pem"), key); err != nil {
		return "", err
	}
	if err = write(t.work("repos"), t.work("packages.adb")+"\n"); err != nil {
		return "", err
	}
	before, err := installedPair()
	if err != nil {
		return "", err
	}
	notice("update", "INFO", "installed", before.String())
	progress("index", "正在获取管理器索引")
	if err = downloadAsset(origin, t.work("packages.adb"), "packages.adb", "index", 2<<20); err != nil {
		return "", err
	}
	if _, err = t.localAPK("index-signature", "verify", t.work("packages.adb")); err != nil {
		return "", err
	}
	listing, err := t.localAPK("verify-index", "list", "--available", name, luciName)
	if err != nil {
		return "", err
	}
	available, err := parsePair(listing, arch)
	if err != nil {
		return "", fmt.Errorf("检查签名索引失败：%w", err)
	}
	if available.manager != available.luci {
		return "", errors.New("软件源两个包版本不一致，请稍后重试")
	}
	v := available.manager
	event{Level: "INFO", Stage: "index", Message: "索引验证通过，可用版本 " + v, Version: v}.save("update")
	if install && target != v {
		return "", errors.New("目标版本已变化，请重新检查更新")
	}
	if before == available {
		return "已是最新", nil
	}
	for _, old := range slices.Compact([]string{before.manager, before.luci}) {
		if old == v {
			continue
		}
		c, e := apkCommand("core-version", managerAPK, "--repositories-file", "/dev/null", "version", "-t", old, v)
		if e != nil || c != "<" {
			return "", errors.New("未能确认新版本，拒绝降级")
		}
	}
	if !install {
		return v, nil
	}
	for _, pkg := range []string{name, luciName} {
		if pkg == name {
			progress("download-"+pkg, "正在下载 Manager")
		} else {
			progress("download-"+pkg, "正在下载 LuCI")
		}
		file := pkg + "-" + v + ".apk"
		if err = downloadAsset(origin, t.work(file), file, "download-"+pkg, 32<<20); err != nil {
			return "", err
		}
		if _, err = t.localAPK("verify-"+pkg, "verify", t.work(file)); err != nil {
			return "", err
		}
	}
	// apk fetch verifies package identity against the signed index. Discard
	// its binary output. Never install a different signed build under this name.
	progress("identity", "正在核对软件包与索引")
	if _, err = t.localAPK("identity", "fetch", "--available", "--stdout", name, luciName); err != nil {
		return "", err
	}
	opLock, err := lock("operation", -1)
	if err != nil {
		return "", errors.New("已有启停或更新任务，请稍后重试")
	}
	defer opLock.Close()
	svc, err := lock("service", -1)
	if err != nil {
		return "", errors.New("服务状态正在变化，请稍后重试")
	}
	defer svc.Close()
	if now, e := installedPair(); e != nil || now != before || t.epoch != text(tmp+"/stopped") {
		return "", errors.New("版本或服务状态已变化，请重新检查")
	}
	finishPhase() // We own service.lock now. A previous job may have been interrupted.
	state := runtimeState()
	if state.State != "running" && state.State != "stopped" {
		return "", errors.New("核心状态未确认，请先处理服务异常")
	}
	var restart *candidate
	if state.State == "running" && before.manager != available.manager {
		if t.c, err = readConfig(); err != nil {
			return "", err
		}
		if _, err = resources(t.c.Main); err != nil {
			return "", err
		}
		t.profile = text(tmp + "/active")
		restart, err = t.activeSnapshot()
		if err != nil {
			return "", fmt.Errorf("更新前检查运行配置失败：%w", err)
		}
	}
	progress("simulate", "正在模拟安装")
	if _, err = t.localAPK("simulate", "--simulate", "upgrade", name, luciName); err != nil {
		return "", err
	}
	// Prevent the package's init hook from restarting between packages.
	// Only this process resumes the previously active configuration.
	if current := runtimeState(); current != state {
		return "", errors.New("核心状态已变化，请重新检查")
	}
	hook, err := lock("install-hook", -1)
	if err != nil {
		return "", err
	}
	defer hook.Close()
	progress("install", "正在离线安装管理器")
	phase("正在安装管理器")
	defer finishPhase()
	after, err := installPair(before, available, t.localAPK, installedPair)
	if err != nil {
		return "", err
	}
	if restart != nil {
		progress("service", "正在重启并检查核心")
		if live := managed(); live.pid != state.PID || live.start != state.Start || !same(base+"/run/config.json", restart.data) {
			return "", errors.New("软件包已更新，核心实例或配置已变化，跳过重启，请确认运行状态")
		}
		if _, err = t.deploy("restart", *restart); err != nil {
			return "", fmt.Errorf("软件包已更新，核心重启失败：%w", err)
		}
	}
	finishPhase()
	if runtimeState().State != state.State {
		return "", errors.New("软件包已更新，核心运行状态异常，请检查服务")
	}
	return "更新完成 · " + after.String(), nil
}

func installPair(before, want pair, run func(string, ...string) (string, error), read func() (pair, error)) (pair, error) {
	current := before
	for i := 0; i < 2; i++ {
		args := []string{"upgrade"}
		if current.manager != want.manager {
			args = append(args, name)
		}
		if current.luci != want.luci {
			args = append(args, luciName)
		}
		_, err := run("install", args...)
		after, e := read()
		if e != nil {
			return after, fmt.Errorf("安装后无法核对版本：%w", e)
		}
		if after == want {
			if err != nil {
				return after, fmt.Errorf("两个包的版本已更新，但 APK 报错，未执行核心重启，请查看更新日志：%w", err)
			}
			return after, nil
		}
		if i == 0 && after != current && after != want &&
			(after.manager == want.manager && after.luci == current.luci || after.luci == want.luci && after.manager == current.manager) {
			notice("update", "WARN", "repair", "部分升级，使用本地包修复 "+after.String())
			current = after
			continue
		}
		if err == nil {
			err = errors.New("版本核验失败，请检查版本锁定")
		}
		return after, fmt.Errorf("%w，当前 %s", err, after)
	}
	return current, errors.New("未完成安装")
}

// Use the active snapshot, not an unapplied profile selection or a remote subscription.
func (t task) activeSnapshot() (*candidate, error) {
	data, err := readSmall(base + "/run/config.json")
	if err != nil {
		return nil, err
	}
	info, err := t.validate(data)
	if err != nil {
		return nil, err
	}
	_, key, _ := strings.Cut(text(base+"/run/verified"), " ")
	key, _, _ = strings.Cut(key, " ")
	return &candidate{data: data, checked: info, key: key}, nil
}

func downloadAsset(origin, path, file, stage string, limit int64) error {
	for attempt := 1; attempt <= 3; attempt++ {
		start := time.Now()
		retry, err := fetchAsset(origin+"/"+file, path, limit)
		ev := event{Level: "INFO", Stage: stage, Message: file + " 下载完成", Elapsed: time.Since(start).Milliseconds(), Attempt: attempt}
		if err == nil {
			ev.save("update")
			return nil
		}
		ev.Level = "ERROR"
		ev.Kind = "download"
		if os.IsTimeout(err) {
			ev.Kind = "timeout"
		}
		ev.Detail = err.Error()
		ev.Message = file + " 下载失败"
		if !retry || attempt == 3 {
			ev.save("update")
			return fmt.Errorf("%s：%s", ev.Message, sanitize(ev.Detail))
		}
		ev.Level = "WARN"
		ev.Message += "，准备重试"
		ev.save("update")
		time.Sleep(time.Duration(attempt) * time.Second)
	}
	return errors.New("下载失败")
}
func fetchAsset(url, path string, limit int64) (bool, error) {
	client := http.Client{Timeout: 40 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(url)
	if err != nil {
		return true, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return resp.StatusCode >= 500 || resp.StatusCode == 429 || resp.StatusCode == 408, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > limit {
		return false, errors.New("文件超过大小限制")
	}
	f, err := os.Create(path)
	if err != nil {
		return false, err
	}
	n, e := io.Copy(f, io.LimitReader(resp.Body, limit+1))
	closeErr := f.Close()
	if e != nil {
		return true, e
	}
	if n == 0 {
		return true, io.ErrUnexpectedEOF
	}
	if n > limit {
		return false, errors.New("文件超过大小限制")
	}
	return false, closeErr
}

func apkStageName(stage string) string {
	labels := map[string]string{
		"index-signature":    "验证索引签名",
		"installed":          "读取已安装版本",
		"verify-index":       "读取软件源版本",
		"verify-" + name:     "验证 Manager 签名",
		"verify-" + luciName: "验证 LuCI 签名",
		"identity":           "核对软件包与索引",
		"simulate":           "模拟安装",
		"install":            "离线安装",
		"core-version":       "比较版本",
		"core-info":          "读取核心版本",
		"core-update":        "刷新核心源",
		"core-fetch":         "获取核心包",
		"core-verify":        "验证核心包",
		"core-add":           "安装核心包",
		"core-del":           "移除核心包",
		"core-fix":           "修复核心包",
		"core-simulate":      "模拟安装核心",
	}
	if label := labels[stage]; label != "" {
		return label
	}
	return "APK " + stage
}

type apkPurpose uint8

const (
	coreAPK apkPurpose = iota
	managerAPK
	backupAPK // fetching a previous package is optional, with a local binary backup
)

func apkCommand(stage string, purpose apkPurpose, args ...string) (string, error) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "apk", args...)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	if stage == "identity" {
		cmd.Stdout = io.Discard
	}
	cmd.Stderr = &stderr
	err := cmd.Run()
	output := strings.TrimSpace(stdout.String())
	if journal.id != "" && (purpose == managerAPK || strings.HasPrefix(journal.op, "core-")) {
		label := apkStageName(stage)
		ev := event{Level: "INFO", Stage: stage, Message: label + "完成", Elapsed: time.Since(start).Milliseconds()}
		if stage == "installed" || stage == "core-info" || stage == "core-version" {
			ev.Level = "DEBUG"
		}
		// "apk info -e" returns 1 for a missing package. A missing core is
		// normal on first install or when the user manages the binary manually.
		if stage == "core-info" && cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 1 && output == "" && stderr.Len() == 0 {
			ev.Message = "未安装 sing-box APK"
		} else if err != nil {
			code := -1
			if cmd.ProcessState != nil {
				code = cmd.ProcessState.ExitCode()
			}
			ev.Level = "ERROR"
			ev.Exit = &code
			ev.Kind = "apk"
			if strings.HasPrefix(stage, "verify-") || stage == "index-signature" || stage == "core-verify" {
				ev.Kind = "signature"
			}
			if stage == "identity" {
				ev.Kind = "identity"
			}
			ev.Detail = strings.TrimSpace(output + "\n" + stderr.String())
			ev.Message = fmt.Sprintf("%s失败，退出码 %d", label, code)
			if ctx.Err() != nil {
				ev.Kind = "timeout"
				ev.Message = label + "超时"
			}
			if purpose == backupAPK {
				// No effect on last-error or the primary task's failed stage.
				ev.Level = "WARN"
				ev.Message = "准备回滚包时" + ev.Message
			}
			err = errors.New(ev.Message)
		}
		ev.save("update")
	}
	return output, err
}
