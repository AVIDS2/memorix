package main

import (
	"syscall"
	"testing"
)

func TestOpenPipe(t *testing.T) {
	for _, tc := range []struct {
		name      string
		busy      int
		final     error
		wantCalls int
		wantErr   error
	}{
		{"available", 0, nil, 1, nil},
		{"burst", 3, nil, 4, nil},
		{"denied", 0, syscall.ERROR_ACCESS_DENIED, 1, syscall.ERROR_ACCESS_DENIED},
		{"host exited", 1, syscall.ERROR_FILE_NOT_FOUND, 2, syscall.ERROR_FILE_NOT_FOUND},
		{"exhausted", 100, nil, 8, errPipeBusy},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			h, err := openPipe(func() (syscall.Handle, error) {
				calls++
				if calls <= tc.busy {
					return syscall.InvalidHandle, errPipeBusy
				}
				if tc.final != nil {
					return syscall.InvalidHandle, tc.final
				}
				return syscall.Handle(42), nil
			})
			if calls != tc.wantCalls || err != tc.wantErr || (err == nil && h != 42) {
				t.Fatalf("calls=%d handle=%d err=%v", calls, h, err)
			}
		})
	}
}
