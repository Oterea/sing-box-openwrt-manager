// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Pinned from Oterea/wrtbox public-key.pem. Never execute a remote feed script.
const wrtKey = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyJX9ZATnQQ13bwmFtXthoOfMIDz0
nZKQo1+ckn0zgfGsmM5Osr6vqmEe3aJKBtFGk2jP1P9MLDqXm268NTU9EA==
-----END PUBLIC KEY-----
`
const feedList = "/etc/apk/repositories.d/customfeeds.list"
const feedKey = "/etc/apk/keys/wrtbox.pem"
const feedBase = "https://wrtbox.pages.dev/openwrt-25.12/"

var feedPattern = regexp.MustCompile(`^https://wrtbox\.pages\.dev/openwrt-25\.12/(stable|beta|michongs)/(ghproxy|direct|server)/([a-zA-Z0-9_-]+)/packages\.adb$`)
var feedChoice = regexp.MustCompile(`^(stable|beta|michongs)-(auto|ghproxy|direct|server)$`)
var versionPattern = regexp.MustCompile(`^[0-9][a-zA-Z0-9._+-]{0,79}$`)

type feedState struct {
	Arch, Channel, Mode, URL, Installed, Origin, Available, Checked, Compare, Token, Problem string
	NeedsKey, Exists, Running                                                                bool
}

func releaseField(s, k string) string {
	for _, line := range strings.Split(s, "\n") {
		if v, ok := strings.CutPrefix(line, k+"="); ok {
			return strings.Trim(strings.TrimSpace(v), "'\x22")
		}
	}
	return ""
}
func isWrt(line string) bool {
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "#"))
	return strings.HasPrefix(s, "https://wrtbox.pages.dev/") || strings.HasPrefix(s, "https://wrtbox.czuouo.workers.dev/")
}
func replaceFeed(contents, url string) string {
	var out strings.Builder
	for _, line := range strings.SplitAfter(contents, "\n") {
		if !isWrt(line) {
			out.WriteString(line)
		}
	}
	if out.Len() > 0 && !strings.HasSuffix(out.String(), "\n") {
		out.WriteByte('\n')
	}
	return out.String() + url + "\n"
}

func apk(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "apk", args...)
	out, e := cmd.Output()
	return strings.TrimSpace(string(out)), e
}
func installedAPK() string {
	out, _ := apk("--repositories-file", "/dev/null", "info", "-e", "-v", "sing-box")
	for _, line := range strings.Split(out, "\n") {
		if v, ok := strings.CutPrefix(line, "sing-box-"); ok && versionPattern.MatchString(v) {
			return v
		}
	}
	return ""
}
func coreState() feedState {
	release := text("/etc/openwrt_release")
	s := feedState{Arch: releaseField(release, "DISTRIB_ARCH"), Installed: installedAPK(), Running: managed().pid > 0}
	if s.Arch == "" {
		s.Arch = text("/etc/apk/arch")
	}
	series := releaseField(release, "DISTRIB_RELEASE")
	if !(series == "25.12" || strings.HasPrefix(series, "25.12.") || strings.HasPrefix(series, "25.12-")) || (s.Arch != "aarch64_generic" && s.Arch != "x86_64") {
		s.Problem = "wrtbox 目前仅提供 25.12 的 aarch64_generic 和 x86_64 软件包"
	}
	_, err := os.Lstat(core)
	s.Exists = err == nil
	if v, ch, ok := strings.Cut(text(base+"/core-origin"), " "); ok && v == s.Installed && feedChoice.MatchString(ch+"-auto") {
		s.Origin = ch
	}
	for _, line := range strings.Split(text(feedList), "\n") {
		m := feedPattern.FindStringSubmatch(strings.TrimSpace(line))
		if m != nil && m[3] == s.Arch {
			s.URL = m[0]
			s.Channel = m[1]
			s.Mode = m[2]
			if text(base+"/core-auto") == s.URL {
				s.Mode = "auto"
			}
		}
	}
	s.NeedsKey = text(feedKey) != strings.TrimSpace(wrtKey)
	var cached feedState
	if json.Unmarshal([]byte(text(tmp+"/core-candidate")), &cached) == nil && cached.URL == s.URL && s.URL != "" && cached.Installed == s.Installed && cached.Exists == s.Exists && cached.Running == s.Running && text(feedKey) == strings.TrimSpace(wrtKey) {
		s.Available = cached.Available
		s.Compare = cached.Compare
		s.Checked = cached.Checked
		s.Token = cached.Token
	}
	return s
}

func autoMode() string {
	for _, v := range []struct{ mode, url string }{{"ghproxy", "https://gh-proxy.org/https://github.com/Oterea/wrtbox/releases/latest"}, {"direct", "https://github.com/Oterea/wrtbox/releases/latest"}} {
		client := http.Client{Timeout: 4 * time.Second}
		r, e := client.Head(v.url)
		if e == nil {
			r.Body.Close()
			if r.StatusCode < 400 {
				return v.mode
			}
		}
	}
	return "server"
}

// The isolated repository and key list exclude other providers of sing-box.
func (t task) feedAPK(url string, args ...string) (string, error) {
	keys := t.work("keys")
	if err := os.MkdirAll(keys, 0700); err != nil {
		return "", err
	}
	if err := write(keys+"/wrtbox.pem", wrtKey); err != nil {
		return "", err
	}
	repo := t.work("repositories")
	if err := write(repo, url+"\n"); err != nil {
		return "", err
	}
	return apk(append([]string{"--repositories-file", repo, "--keys-dir", keys}, args...)...)
}
func candidateVersion(out, arch string) string {
	for _, line := range strings.Fields(out) {
		v, ok := strings.CutPrefix(filepath.Base(line), "sing-box_")
		if !ok {
			continue
		}
		v, ok = strings.CutSuffix(v, "_openwrt_"+arch+".apk")
		if ok && versionPattern.MatchString(v) {
			return v
		}
	}
	return ""
}
func (t task) queryFeed(s *feedState) error {
	if _, err := t.feedAPK(s.URL, "update"); err != nil {
		return errors.New("无法更新 wrtbox 索引，请检查网络或签名")
	}
	out, err := t.feedAPK(s.URL, "fetch", "--simulate", "--url", "sing-box")
	v := candidateVersion(out, s.Arch)
	if err != nil || v == "" {
		return errors.New("此频道没有匹配架构的已签名核心，请检查来源")
	}
	s.Available = v
	s.Checked = stamp()
	s.Compare = ""
	if s.Installed != "" {
		s.Compare, err = apk("version", "-t", s.Installed, v)
		if err != nil || !(s.Compare == "<" || s.Compare == "=" || s.Compare == ">") {
			return errors.New("无法比较 APK 版本")
		}
	}
	s.Token = digest([]byte(t.dir + s.URL + v))[:24]
	return nil
}
func saveFeed(s feedState) error {
	for _, path := range []string{feedKey, feedList} {
		if e := os.MkdirAll(filepath.Dir(path), 0755); e != nil {
			return e
		}
	}
	old, e := os.ReadFile(feedList)
	if e != nil && !os.IsNotExist(e) {
		return e
	}
	if e = write(feedKey, wrtKey); e != nil {
		return e
	}
	if e = write(feedList, replaceFeed(string(old), s.URL)); e != nil {
		return e
	}
	if s.Mode == "auto" {
		return write(base+"/core-auto", s.URL)
	}
	os.Remove(base + "/core-auto")
	return nil
}
func (t task) coreAction(op, id string) (string, error) {
	l, e := lock("core-feed", -1)
	if e != nil {
		return "", errors.New("核心管理任务正在执行")
	}
	defer l.Close()
	s := coreState()
	if s.Problem != "" {
		return "", errors.New(s.Problem)
	}
	switch op {
	case "core-save":
		m := feedChoice.FindStringSubmatch(id)
		if m == nil {
			return "", errors.New("无效的 wrtbox 频道或下载方式")
		}
		s.Channel = m[1]
		s.Mode = m[2]
		mode := s.Mode
		if mode == "auto" {
			mode = autoMode()
		}
		s.URL = feedBase + s.Channel + "/" + mode + "/" + s.Arch + "/packages.adb"
	case "core-check":
		if s.URL == "" || id != s.Channel+"-"+s.Mode {
			return "", errors.New("请先保存软件源或刷新页面")
		}
	case "core-install":
		if s.Token == "" || s.Token != id {
			return "", errors.New("状态已变化，请重新检查版本")
		}
		return t.installCore(s)
	default:
		return "", errors.New("未知操作")
	}
	os.Remove(tmp + "/core-candidate")
	if e = t.queryFeed(&s); e != nil {
		return "", e
	}
	if op == "core-save" {
		if e = saveFeed(s); e != nil {
			return "", e
		}
	} else if text(feedKey) != strings.TrimSpace(wrtKey) {
		return "", errors.New("请重新保存软件源以配置公钥")
	}
	b, _ := json.Marshal(s)
	if e = publish(tmp+"/core-candidate", b); e != nil {
		return "", e
	}
	return fmt.Sprintf("wrtbox %s 可用版本 %s", s.Channel, s.Available), nil
}
