package main

import (
	"errors"
	"os"
	"os/exec"
	"regexp"
	"syscall"
)

func configure(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }

var localPipe = regexp.MustCompile(`^\\\\\.\\pipe\\memorix-stdio-[0-9a-f]{32}$`)

func connect(name string) (transport, error) {
	if !localPipe.MatchString(name) {
		return nil, errors.New("unexpected pipe name")
	}
	p, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	// Never grant an impersonation level to the pipe server. Overlapped I/O
	// allows the two directions to make progress independently.
	const anonymousSQOS = 0x100000
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ|syscall.GENERIC_WRITE,
		0, nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OVERLAPPED|anonymousSQOS, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), name), nil
}
