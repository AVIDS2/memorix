//go:build darwin || linux

package main

import (
	"errors"
	"net"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

func configure(*exec.Cmd) {}

var localSocket = regexp.MustCompile(`^memorix-stdio-[0-9a-f]{32}$`)

func connect(name string) (transport, error) {
	if runtime.GOOS == "linux" {
		if !strings.HasPrefix(name, "\x00") || !localSocket.MatchString(name[1:]) {
			return nil, errors.New("unexpected abstract socket")
		}
		name = "@" + name[1:]
	} else if !filepath.IsAbs(name) || !localSocket.MatchString(filepath.Base(name)) {
		return nil, errors.New("unexpected socket path")
	}
	return net.DialTimeout("unix", name, 3*time.Second)
}
