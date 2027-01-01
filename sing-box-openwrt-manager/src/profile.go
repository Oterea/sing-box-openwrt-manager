package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"
)

// Match rpcd's stamp. The manager publishes every changed file by rename,
// so a same-size replacement also changes the inode.
func profileRevision(st os.FileInfo) string {
	return fmt.Sprintf("%d-%d-%d", int64(st.Sys().(*syscall.Stat_t).Ino), st.Size(), st.ModTime().Unix())
}

func saveProfile(id, token, revision string) error {
	if !idPattern.MatchString(id) || !idPattern.MatchString(token) {
		return errors.New("配置名称或上传标识无效")
	}
	path := tmp + "/upload." + id + "." + token
	defer os.Remove(path)
	b, e := readSmall(path)
	if e != nil {
		return errors.New("读取暂存配置失败")
	}
	if !json.Valid(b) || bytes.TrimSpace(b)[0] != '{' {
		return errors.New("配置必须是有效的 JSON 对象")
	}
	l, e := lock("profile."+id, 0)
	if e != nil {
		return e
	}
	defer l.Close()
	target := base + "/profiles/" + id + ".json"
	st, err := os.Stat(target)
	if revision == "new" {
		if err == nil {
			return errors.New("同名文件已存在，请更换文件名")
		}
		if !os.IsNotExist(err) {
			return errors.New("无法检查配置文件")
		}
	} else if err != nil || !st.Mode().IsRegular() || profileRevision(st) != revision {
		return errors.New("配置已更改或已删除，请保留草稿并重新打开文件")
	}
	if publish(target, b) != nil {
		return errors.New("保存配置失败，请检查存储空间")
	}
	return nil
}
func rpcCommand(args []string) bool {
	switch args[0] {
	case "client":
		var id, source string
		if len(args) >= 3 {
			id = args[2]
		}
		if len(args) == 4 {
			source = args[3]
		}
		if len(args) < 2 || len(args) > 4 || !clientEvent(args[1], id, source) {
			os.Exit(2)
		}
	case "diagnostics":
		setLocalZone()
		c, e := readConfig()
		if e != nil {
			os.Exit(1)
		}
		data, e := diagnostic(c)
		if e != nil {
			os.Exit(1)
		}
		os.Stdout.Write(data)
	case "save-profile":
		if len(args) != 4 {
			os.Exit(2)
		}
		setLocalZone()
		beginJournal("save-profile", args[2])
		now := time.Now()
		if e := saveProfile(args[1], args[2], args[3]); e != nil {
			finishJournal(e.Error(), e, now)
			fmt.Println(e)
			os.Exit(1)
		}
		finishJournal("已保存本地配置", nil, now)
	default:
		return false
	}
	return true
}
