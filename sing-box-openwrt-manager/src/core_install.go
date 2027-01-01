// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

func fetchPackage(dir, version string, run func(...string) (string, error)) (string, error) {
	if err := os.Mkdir(dir, 0700); err != nil {
		return "", err
	}
	if _, err := run("fetch", "--available", "--pkgname-spec", "${name}-${version}.apk", "--output", dir, "sing-box"); err != nil {
		return "", errors.New("下载核心失败，请重新检查版本或切换下载方式")
	}
	files, err := filepath.Glob(dir + "/*.apk")
	if err != nil || len(files) != 1 {
		return "", errors.New("未找到唯一的核心安装包")
	}
	if filepath.Base(files[0]) != "sing-box-"+version+".apk" {
		return "", errors.New("下载版本与确认版本不符，请重新检查")
	}
	if _, err = run("verify", files[0]); err != nil {
		return "", errors.New("核心 APK 签名验证失败")
	}
	return files[0], nil
}

// A manual core can be a symlink. Preserve the link itself during takeover.
func backupCore(dst string) error {
	st, err := os.Lstat(core)
	if err != nil {
		return err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		target, e := os.Readlink(core)
		if e != nil {
			return e
		}
		return os.Symlink(target, dst)
	}
	if !st.Mode().IsRegular() {
		return errors.New("核心路径不是普通文件")
	}
	in, err := os.Open(core)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Chmod(st.Mode().Perm()), out.Close())
}

// Only the previous wrtbox channel can supply a rollback package. The
// original executable is backed up separately even if its APK has expired.
func (t task) previousPackage(s feedState, pkg string) string {
	if s.Installed == "" || s.Origin == "" {
		return ""
	}
	if s.Origin == s.Channel {
		if s.Installed == s.Available {
			return pkg
		}
		return ""
	}
	parts := feedPattern.FindStringSubmatch(s.URL)
	if parts == nil || !feedChoice.MatchString(s.Origin+"-"+parts[2]) {
		return ""
	}
	previous := s
	previous.URL = feedBase + s.Origin + "/" + parts[2] + "/" + s.Arch + "/packages.adb"
	if t.queryFeed(&previous, backupAPK) != nil || previous.Available != s.Installed {
		return ""
	}
	path, _ := fetchPackage(t.work("old"), s.Installed, func(args ...string) (string, error) { return t.feedAPK(backupAPK, previous.URL, args...) })
	return path
}

func (t task) installCore(s feedState) (string, error) {
	oldToken := s.Token
	if err := checkForeign(managed()); err != nil {
		return "", err
	}
	target := s.Available
	if e := t.queryFeed(&s, coreAPK); e != nil {
		return "", e
	}
	if s.Available != target {
		return "", errors.New("索引版本已变更，请重新检查后确认")
	}
	pkg, e := fetchPackage(t.work("new"), target, func(args ...string) (string, error) { return t.feedAPK(coreAPK, s.URL, args...) })
	if e != nil {
		return "", e
	}
	// Simulate before interrupting the service. No other source can supply the target.
	if _, e = coreAPK.apk("--simulate", "add", pkg); e != nil {
		return "", errors.New("安装模拟失败，请检查依赖、版本约束和存储空间")
	}
	old := t.previousPackage(s, pkg)
	svc, e := lock("service", -1)
	if e != nil {
		return "", e
	}
	defer svc.Close()
	defer finishPhase()
	check, e := lock("check", 0)
	if e != nil {
		return "", e
	}
	defer check.Close()
	if coreState().Token != oldToken || text(tmp+"/stopped") != t.epoch {
		return "", errors.New("核心或运行状态已变化，请重新检查")
	}
	p := managed()
	if coreGeneration(p) != s.Generation {
		return "", errors.New("核心实例已变化，请重新检查")
	}
	if e = checkForeign(p); e != nil {
		return "", e
	}
	if !s.Running && (text(tmp+"/active") != "" || text(tmp+"/uncertain") != "") {
		return "", errors.New("上次运行异常，请先停止托管服务再安装")
	}
	var args []string
	var wanted configInfo
	profile := text(tmp + "/active")
	file := base + "/run/config.json"
	if s.Running {
		b, err := readSmall(file)
		if err != nil {
			return "", err
		}
		wanted, err = inspect(b, "basic")
		if err != nil || json.Unmarshal([]byte(text(tmp+"/resources")), &args) != nil || profile == "" {
			return "", errors.New("无法确认当前运行状态，已取消安装")
		}
	}
	backup := t.work("previous")
	if s.Exists {
		if e = backupCore(backup); e != nil {
			return "", fmt.Errorf("备份原核心失败: %w", e)
		}
	}
	if coreGeneration(managed()) != s.Generation {
		return "", errors.New("备份期间核心实例已变化")
	}
	// A killed process skips deferred cleanup. Once the active installation
	// can change, retain the executable and any package needed for recovery.
	if s.Exists || old != "" {
		keep := "old"
		if old == pkg {
			keep = "new"
		}
		if err := write(t.work("recovery"), keep); err != nil {
			return "", fmt.Errorf("无法记录核心备份状态: %w", err)
		}
	}
	phase("正在更新核心")
	os.Remove(tmp + "/core-candidate")
	if s.Running {
		if e = write(tmp+"/uncertain", "1"); e != nil {
			return "", e
		}
		if e = halt(false); e != nil {
			return "", e
		}
	}
	var warning string
	restart := func(stage string) error {
		if !s.Running {
			return nil
		}
		if err := t.checkConfig(context.Background(), file, stage); err != nil {
			return err
		}
		confirmed, err := launch(args)
		if err != nil {
			return err
		}
		if managed() != confirmed {
			return errors.New("写入状态前核心已退出")
		}
		warning = t.recordState(profile, "", args, true, wanted, confirmed)
		return nil
	}
	if e = checkForeign(process{}); e != nil {
		if s.Running {
			return "", fmt.Errorf("旧实例已停止，%w", e)
		}
		return "", e
	}
	apply := func() error {
		if s.Installed == "" && s.Exists {
			if err := os.Remove(core); err != nil {
				return err
			}
		}
		if s.Installed == target && s.Origin == s.Channel && s.Exists {
			_, e = t.feedAPK(coreAPK, s.URL, "fix", "--reinstall", "sing-box")
		} else {
			_, e = coreAPK.apk("add", pkg)
		}
		if e != nil || installedAPK() != target || requireCore() != nil {
			return errors.New("安装或版本核验失败")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if exec.CommandContext(ctx, core, "version").Run() != nil {
			return errors.New("核心执行失败")
		}
		return restart("core-validate")
	}
	if err := apply(); err != nil {
		phase("正在回滚核心")
		outcome := event{Level: "ERROR", Stage: "rollback", Kind: "service", Message: "核心回滚失败"}
		defer func() { outcome.save("update") }()
		if s.Running && halt(true) != nil {
			return "", fmt.Errorf("%w，停止新实例失败", err)
		}
		restored := false
		if s.Installed == "" {
			if installedAPK() != "" {
				_, e = coreAPK.apk("--repositories-file", "/dev/null", "del", "sing-box")
				if e != nil {
					return "", fmt.Errorf("%w，移除新包失败", err)
				}
			}
			restored = true
		} else if old != "" {
			_, e = coreAPK.apk("--repositories-file", "/dev/null", "add", old)
			restored = e == nil && installedAPK() == s.Installed
		}
		if s.Exists && (!restored || s.Installed == "") {
			// Copy back via an adjacent temporary file for cross-filesystem restores.
			if e = restoreCore(backup); e != nil {
				if os.Rename(backup, tmp+"/recovery-core") == nil {
					return "", fmt.Errorf("%w，恢复失败，已保留原文件于 %s/recovery-core", err, tmp)
				}
				return "", fmt.Errorf("%w，恢复核心文件失败: %v", err, e)
			}
		}
		if e = restart("rollback-validate"); e != nil {
			if prev := taskFailure.Load(); prev != nil && prev.Job == journal.id && prev.Stage == "rollback-validate" {
				outcome.FailedStage, outcome.Kind, outcome.Detail, outcome.Exit = prev.Stage, prev.Kind, prev.Detail, prev.Exit
			}
			if stopErr := halt(true); stopErr != nil {
				return "", fmt.Errorf("%w，恢复失败: %v，清理失败: %v", err, e, stopErr)
			}
			os.Remove(tmp + "/active")
			return "", fmt.Errorf("%w，恢复服务失败: %v", err, e)
		}
		if !restored {
			outcome = event{Level: "WARN", Stage: "rollback", Kind: "partial", Message: "已恢复核心文件，请核对 APK 安装记录" + warning}
			return "", fmt.Errorf("%w，已恢复核心文件，请核对 APK 安装记录%s", err, warning)
		}
		outcome = event{Level: "INFO", Stage: "rollback", Message: "已恢复原核心和服务状态" + warning}
		return "", fmt.Errorf("%w，已恢复原状态%s", err, warning)
	}
	if write(base+"/core-origin", target+" "+s.Channel) != nil {
		return "核心已安装，但来源记录写入失败" + warning, nil
	}
	return "已安装 wrtbox " + s.Channel + " " + target + warning, nil
}

func restoreCore(src string) error {
	dir, err := os.MkdirTemp(filepath.Dir(core), ".restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	dst := dir + "/sing-box"
	if link, e := os.Readlink(src); e == nil {
		if err = os.Symlink(link, dst); err != nil {
			return err
		}
	} else {
		cmd := exec.Command("cp", "-p", src, dst)
		if err = cmd.Run(); err != nil {
			return err
		}
	}
	return os.Rename(dst, core)
}
