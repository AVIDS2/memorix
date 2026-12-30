package main

import (
	"errors"
	"os"
	"os/exec"
	"regexp"
	"syscall"
	"time"
)

func configure(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }

var localPipe = regexp.MustCompile(`^\\\\\.\\pipe\\memorix-stdio-[0-9a-f]{32}$`)

// Concurrent editors can arrive before Node posts the next pipe instance.
// Retry only the open, before authentication or any user input is forwarded.
const errPipeBusy syscall.Errno = 231 // ERROR_PIPE_BUSY

func openPipe(open func() (syscall.Handle, error)) (syscall.Handle, error) {
	for delay := 2 * time.Millisecond; ; delay *= 2 {
		h, err := open()
		if err != errPipeBusy || delay > 128*time.Millisecond {
			return h, err
		}
		time.Sleep(delay)
	}
}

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
	h, err := openPipe(func() (syscall.Handle, error) {
		return syscall.CreateFile(p, syscall.GENERIC_READ|syscall.GENERIC_WRITE,
			0, nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OVERLAPPED|anonymousSQOS, 0)
	})
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), name), nil
}
