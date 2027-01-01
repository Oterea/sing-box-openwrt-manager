package main

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func agent(o options) string {
	if o["user_agent"] == "" {
		return "sing-box"
	}
	return o["user_agent"]
}
func source(o options) string {
	if o["url"] == "" {
		return ""
	}
	return digest([]byte(o["url"] + "\x00" + agent(o)))
}
func quota(header string) string {
	data := map[string]int64{}
	for _, item := range strings.Split(header, ";") {
		k, v, _ := strings.Cut(item, "=")
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		switch k {
		case "download", "upload", "total", "expire":
			n, err := strconv.ParseInt(v, 10, 64)
			if err == nil && n >= 0 && len(v) <= 16 && v[0] >= '0' && v[0] <= '9' {
				data[k] = n
			}
		}
	}
	if len(data) == 0 {
		return ""
	}
	b, _ := json.Marshal(data)
	return string(b)
}

var errTooLarge = errors.New("配置超过 8 MiB")
var errRedirect = errors.New("订阅重定向被拒绝")

// Keep the notification short. Only locally generated, safe facts go in
// the per-subscription detail, never a response body or raw check log.
type subscriptionFailure struct {
	cause  error
	detail string
}

func (e *subscriptionFailure) Error() string { return e.cause.Error() }
func (e *subscriptionFailure) Unwrap() error { return e.cause }

func failureDetail(stage string, err error) string {
	detail := err.Error()
	var failure *subscriptionFailure
	if errors.As(err, &failure) {
		detail = failure.detail
	}
	return "失败阶段  " + stage + "\n" + detail
}

// Only return fixed messages. Network errors may contain subscription tokens.
func transferFailure(err error, reading bool) (error, bool) {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var netErr net.Error
	switch {
	case errors.Is(err, errTooLarge):
		return errTooLarge, false
	case errors.Is(err, errRedirect):
		return errRedirect, false
	case errors.As(err, &cert):
		return errors.New("TLS 证书验证失败"), false
	case errors.As(err, &dns):
		if dns.IsNotFound {
			return errors.New("订阅服务器域名不存在"), true
		}
		if dns.IsTimeout {
			return errors.New("订阅服务器域名解析超时"), true
		}
		return errors.New("订阅服务器域名解析失败"), true
	case errors.As(err, &netErr) && netErr.Timeout():
		if reading {
			return errors.New("订阅下载超时"), true
		}
		return errors.New("连接订阅服务器或等待响应超时"), true
	case errors.Is(err, syscall.ECONNRESET):
		return errors.New("订阅服务器重置了连接"), true
	case errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EHOSTUNREACH):
		return errors.New("无法到达订阅服务器"), true
	case reading:
		return errors.New("订阅下载中断或内容不完整"), true
	case errors.Is(err, syscall.ECONNREFUSED):
		return errors.New("订阅服务器拒绝连接"), true
	default:
		return errors.New("订阅连接失败，请检查网络和 TLS"), true
	}
}

func download(o options, quick bool) ([]byte, string, error) {
	seconds, retries := o.number("timeout", 30, 1, 120), o.number("retries", 1, 0, 3)
	if quick {
		seconds = min(seconds, 10)
		retries = 0
	}
	req, e := http.NewRequest("GET", o["url"], nil)
	if e != nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") || req.URL.Host == "" {
		return nil, "", errors.New("订阅地址无效")
	}
	req.Header.Set("User-Agent", agent(o))
	client := &http.Client{Timeout: time.Duration(seconds) * time.Second, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if len(via) >= 10 || via[len(via)-1].URL.Scheme == "https" && next.URL.Scheme != "https" {
			return errRedirect
		}
		next.Header.Del("Referer")
		return nil
	}}
	// Never forward a URL-bearing net/http error to logs or RPC clients.
	failure := errors.New("下载失败，请检查网络、TLS 和订阅地址")
	var history []string
	note := func(reason string) {
		history = append(history, fmt.Sprintf("第 %d 次  %s", len(history)+1, reason))
	}
	for i := 0; i <= retries; i++ {
		if i > 0 {
			if journal.id != "" {
				event{Level: "WARN", Stage: "retry", Attempt: i + 1, Message: "订阅下载重试", Detail: failure.Error()}.save("subscription")
			}
			time.Sleep(time.Second << (i - 1))
		}
		resp, err := client.Do(req)
		var retry bool
		if err != nil {
			failure, retry = transferFailure(err, false)
			note(failure.Error())
			if !retry {
				break
			}
			continue
		}
		if resp.StatusCode != 200 {
			resp.Body.Close()
			failure = fmt.Errorf("下载失败，HTTP %d", resp.StatusCode)
			if resp.StatusCode == 429 {
				failure = errors.New("HTTP 429，请求过于频繁")
			}
			// StatusText is local. resp.Status can contain arbitrary server data.
			note(strings.TrimSpace(failure.Error() + " " + http.StatusText(resp.StatusCode)))
			if resp.StatusCode < 500 && resp.StatusCode != 429 && resp.StatusCode != 408 {
				break
			}
			continue
		}
		if resp.ContentLength > maxConfig {
			resp.Body.Close()
			failure = errTooLarge
			note(failure.Error())
			break
		}
		b, err := bounded(resp.Body, resp.ContentLength)
		resp.Body.Close()
		if err != nil {
			failure, retry = transferFailure(err, true)
			note(failure.Error())
			if !retry {
				break
			}
			continue
		}
		return b, quota(strings.Join(resp.Header.Values("Subscription-Userinfo"), ";")), nil
	}
	return nil, "", &subscriptionFailure{failure, fmt.Sprintf("单次超时  %d 秒\n%s", seconds, strings.Join(history, "\n"))}
}
func bounded(r io.Reader, size int64) ([]byte, error) {
	if size > maxConfig {
		return nil, errTooLarge
	}
	if size > 0 {
		b := make([]byte, size)
		if _, e := io.ReadFull(r, b); e != nil {
			return nil, e
		}
		var extra [1]byte
		if n, e := r.Read(extra[:]); n != 0 || e != io.EOF {
			return nil, errors.New("配置长度不符")
		}
		return b, nil
	}
	var b []byte
	for {
		if len(b) == cap(b) {
			buf := make([]byte, len(b), min(maxConfig+1, max(32768, 2*len(b))))
			copy(buf, b)
			b = buf
		}
		n, e := r.Read(b[len(b):cap(b)])
		b = b[:len(b)+n]
		if len(b) > maxConfig {
			return nil, errTooLarge
		}
		if e == io.EOF {
			break
		}
		if e != nil {
			return nil, e
		}
	}
	if len(b) == 0 {
		return nil, errors.New("空配置")
	}
	return b, nil
}
func downloadSlot() (*os.File, error) {
	for i := 0; i < 300; i++ {
		for _, k := range []string{"download0", "download1"} {
			f, e := lock(k, -1)
			if e == nil {
				return f, nil
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil, errors.New("下载队列已满")
}

const subscriptionStatusWarning = "订阅状态保存失败，请检查临时目录空间和权限"

func (t task) subscription(id, op string) (result string, failure error) {
	o, ok := t.c.Subs[id]
	key := source(o)
	if !idPattern.MatchString(id) {
		return "", errors.New("订阅不存在或地址为空")
	}
	dir := base + "/subscriptions/"
	cache := dir + id + "." + key + ".json"
	status := tmp + "/sub." + id
	label := o["label"]
	if label == "" {
		label = id
	}
	started := time.Now()
	phaseName := "读取订阅配置"
	logResult := func(level, message string, err error) {
		ev := event{Level: level, Stage: "subscription", Elapsed: time.Since(started).Milliseconds()}
		if err != nil {
			ev.Stage, ev.Kind = phaseName, "subscription"
			ev.Detail = failureDetail(phaseName, err)
			message = err.Error()
		}
		ev.Message = label + " · " + strings.TrimPrefix(message, label+" ")
		ev.save("subscription")
	}
	statusLost := false
	defer func() {
		if failure != nil {
			logResult("ERROR", "", failure)
		} else {
			logResult("INFO", result, nil)
		}
		// Preserve the actual outcome and any original error, including
		// recovery sentinels. A missing status file must not trigger rollback.
		if statusLost {
			if failure != nil {
				failure = fmt.Errorf("%w；%s", failure, subscriptionStatusWarning)
			} else {
				result += "；" + subscriptionStatusWarning
			}
		}
	}()
	if !ok || key == "" {
		return "", errors.New("订阅不存在或地址为空")
	}
	scheduled := op == "scheduled"
	if scheduled {
		op = "restart"
	}
	phaseName = "等待订阅锁"
	before := text(status)
	l, e := lock("subscription."+id, 10*time.Second)
	if e != nil {
		if op != "refresh" {
			if b, err := readSmall(cache); err == nil {
				phaseName = "应用缓存"
				t.snapshot = cache
				msg, err := t.apply(op, candidate{data: b, key: key})
				if err != nil {
					return "", err
				}
				return label + " 更新仍在进行，已使用同源缓存，" + msg, nil
			}
		}
		return "", e
	}
	defer l.Close()
	current := text(status)
	fields := strings.Split(current, "\n")
	last := ""
	if len(fields) >= 6 && fields[4] == key {
		last = fields[2]
		if current != before && fields[0] == "error" && op == "refresh" {
			phaseName = "复用并发更新"
			return "", fmt.Errorf("%s 并发更新失败，%s", label, fields[3])
		}
		if current != before && fields[0] == "ok" {
			if b, err := readSmall(cache); err == nil {
				if checked, err := t.validate(b); err == nil {
					if op == "refresh" {
						return label + " 已复用并发更新", nil
					}
					phaseName = "应用缓存"
					logLine(label + " 复用并发更新结果")
					return t.apply(op, candidate{data: b, key: key, checked: checked})
				}
			}
		}
	}
	record := func(state, msg, detail string) {
		now := stamp()
		if state == "ok" {
			last = now
		}
		fields := []string{state, now, last, strings.ReplaceAll(msg, "\n", " "), key, filepath.Base(t.dir)}
		if detail != "" {
			data, _ := json.Marshal(detail)
			fields = append(fields, string(data))
		}
		if err := write(status, strings.Join(fields, "\n")); err != nil {
			if state == "running" {
				warnStatusWrite("subscription", "subscription-progress", "订阅更新进度保存失败", err)
			} else {
				statusLost = true
				warnStatusWrite("subscription", "subscription-status", subscriptionStatusWarning, err)
			}
		}
	}
	_, err := os.Stat(cache)
	cached := err == nil
	useCache := func() (string, error) {
		b, err := readSmall(cache)
		if err != nil {
			return "", err
		}
		return t.apply(op, candidate{data: b, key: key})
	}
	if cached && op != "refresh" && o["prefer"] != "remote" && (!scheduled || o["auto_apply"] != "1") {
		b, err := readSmall(cache)
		if err == nil {
			checked, checkErr := t.validate(b)
			if checkErr == nil {
				phaseName = "应用缓存"
				msg, err := t.apply(op, candidate{data: b, key: key, checked: checked})
				if err != nil || !scheduled {
					return msg, err
				}
				// Preserve both outcomes when restart precedes a cache-only refresh.
				defer func() {
					detail := "已使用缓存，" + msg
					if failure != nil {
						failure = fmt.Errorf("定时重启完成，%s；订阅更新失败，%w", detail, failure)
					} else {
						result = detail + "；" + result
					}
				}()
				op = "refresh"
			}
		}
	}
	notice("subscription", "INFO", "download", label+" · 正在下载")
	record("running", "正在下载", "")
	phaseName = "等待下载"
	slot, e := downloadSlot()
	var b []byte
	var q string
	if e == nil {
		phaseName = "下载订阅"
		b, q, e = download(o, cached && op != "refresh")
		slot.Close()
	}
	var wanted configInfo
	if e == nil {
		phaseName = "校验配置"
		notice("subscription", "INFO", "validate", label+" · 正在校验")
		wanted, e = t.validate(b)
	}
	if e != nil {
		record("error", e.Error(), failureDetail(phaseName, e))
		if op != "refresh" && cached {
			logResult("WARN", "", e)
			phaseName = "应用缓存"
			if msg, err := useCache(); err == nil {
				return label + " 远程更新失败，已使用同源缓存，" + msg, nil
			} else {
				return "", err
			}
		}
		return "", fmt.Errorf("%s 更新失败，%w", label, e)
	}
	if op == "check" {
		record("checked", "远程配置通过检查，未写入缓存", "")
		return "远程配置检查通过", nil
	}
	phaseName = "读取订阅配置"
	live, e := readConfig()
	if e != nil {
		record("error", "无法读取订阅配置", failureDetail("读取订阅配置", e))
		return "", e
	}
	if source(live.Subs[id]) != key {
		record("error", "订阅来源已变更", "订阅来源已变更，已取消本次更新，请重新尝试。")
		return "", errors.New("订阅来源已变更")
	}
	phaseName = "预写缓存"
	pending, e := stage(cache, b)
	if e == nil && pending.src != "" && !same(pending.src, b) {
		pending.discard()
		e = errors.New("缓存写入内容不一致")
	}
	if e != nil {
		record("error", "缓存预写失败", failureDetail("预写缓存", e))
		return "", e
	}
	defer pending.discard()
	msg := label + " 更新成功"
	if op == "refresh" && (t.profile != "subscription:"+id || live.Subs[id]["auto_apply"] != "1") {
		phaseName = "保存缓存"
		e = pending.commit()
		if e == nil && live.Main["profile"] == "subscription:"+id && managed().pid > 0 && !same(base+"/run/config.json", b) {
			msg += "，当前配置已更新，请重启生效"
		}
	} else {
		if op == "refresh" {
			op = "apply"
		}
		phaseName = "应用配置"
		msg, e = t.apply(op, candidate{b, wanted, key, pending})
	}
	if e != nil {
		record("error", e.Error(), failureDetail(phaseName, e))
		return "", e
	}
	if q != "" {
		write(tmp+"/quota."+id, key+"\n"+stamp()+"\n"+q)
	}
	files, _ := filepath.Glob(dir + id + ".*.json")
	for _, f := range files {
		if f != cache {
			os.Remove(f)
		}
	}
	record("ok", "更新成功", "")
	return msg, nil
}
