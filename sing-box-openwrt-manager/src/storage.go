package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func text(p string) string   { b, _ := os.ReadFile(p); return strings.TrimSpace(string(b)) }
func digest(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
func readSmall(path string) ([]byte, error) {
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil {
		return nil, e
	}
	return bounded(f, st.Size())
}
func same(p string, b []byte) bool {
	f, e := os.Open(p)
	if e != nil {
		return false
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil || st.Size() != int64(len(b)) {
		return false
	}
	var buf [32768]byte
	for len(b) > 0 {
		n, e := io.ReadFull(f, buf[:min(len(b), len(buf))])
		if e != nil || !bytes.Equal(buf[:n], b[:n]) {
			return false
		}
		b = b[n:]
	}
	return true
}

// Temporary files must be on the destination filesystem for atomic rename.
type staged struct{ src, dst string }

func stage(p string, b []byte) (staged, error) {
	if same(p, b) {
		return staged{}, nil
	}
	f, e := os.CreateTemp(filepath.Dir(p), ".stage-")
	if e != nil {
		return staged{}, e
	}
	s := staged{f.Name(), p}
	_, e = f.Write(b)
	if e == nil && strings.HasPrefix(p, base+"/") {
		e = f.Sync()
	}
	closeErr := f.Close()
	if e == nil {
		e = closeErr
	}
	if e != nil {
		s.discard()
		return staged{}, e
	}
	return s, nil
}
func (s staged) discard() {
	if s.src != "" {
		os.Remove(s.src)
	}
}
func (s staged) commit() error {
	if s.src == "" {
		return nil
	}
	return os.Rename(s.src, s.dst)
}
func publish(p string, b []byte) error {
	s, e := stage(p, b)
	if e != nil {
		return e
	}
	defer s.discard()
	return s.commit()
}
func write(p, v string) error { return publish(p, []byte(v)) }

// Progress files are replaced atomically. Store the worker identity in every
// revision so rpcd can detect interruption without expiring a slow download.
func runningJob(message string) string {
	state := "running\n" + message
	if start := workerStart(text("/proc/self/stat")); start != "" {
		state += fmt.Sprintf("\n%d\n%s", os.Getpid(), start)
	}
	return state
}

func workerStart(stat string) string {
	// The second field (comm) may contain spaces or closing parentheses.
	end := strings.LastIndexByte(stat, ')')
	if end >= 0 {
		fields := strings.Fields(stat[end+1:])
		if len(fields) >= 20 && fields[0] != "Z" && fields[0] != "X" {
			return fields[19]
		}
	}
	return ""
}

func runningJobAlive(path string) bool {
	fields := strings.Split(text(path), "\n")
	if len(fields) != 4 || fields[0] != "running" {
		return false
	}
	pid, err := strconv.Atoi(fields[2])
	return err == nil && pid > 0 && workerStart(text(fmt.Sprintf("/proc/%d/stat", pid))) == fields[3]
}

// Probe existing locks only. A missing lock and an active writer have
// distinct meanings for task cleanup and interrupted subscriptions.
func tryLockFile(path string) (*os.File, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// File descriptors are close-on-exec. Never unlink a lock another job may hold.
func lock(key string, wait time.Duration) (*os.File, error) {
	f, e := os.OpenFile(tmp+"/"+key+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	deadline := time.Now().Add(wait)
	for {
		flags := syscall.LOCK_EX
		if wait != 0 {
			flags |= syscall.LOCK_NB
		}
		e = syscall.Flock(int(f.Fd()), flags)
		if e == nil {
			return f, nil
		}
		if e != syscall.EWOULDBLOCK || time.Now().After(deadline) {
			f.Close()
			return nil, fmt.Errorf("%s 正忙", key)
		}
		time.Sleep(100 * time.Millisecond)
	}
}
