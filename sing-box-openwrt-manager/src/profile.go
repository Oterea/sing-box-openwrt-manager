package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"
)

func saveProfile(id, token string) error {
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
	if publish(base+"/profiles/"+id+".json", b) != nil {
		return errors.New("保存配置失败，请检查存储空间")
	}
	return nil
}
func rpcCommand(args []string) bool {
	switch args[0] {
	case "client":
		id := ""
		if len(args) == 3 {
			id = args[2]
		}
		if len(args) < 2 || len(args) > 3 || !clientEvent(args[1], id) {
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
		if len(args) != 3 {
			os.Exit(2)
		}
		setLocalZone()
		beginJournal("save-profile", args[2])
		now := time.Now()
		if e := saveProfile(args[1], args[2]); e != nil {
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
