// Local stdio relay. Node owns the MCP protocol, key and session state.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

type transport interface {
	io.ReadWriteCloser
	SetDeadline(time.Time) error
}

func login(node, dir string, args []string) (transport, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, append([]string{filepath.Join(dir, "stdio-bootstrap.js")}, args...)...)
	configure(cmd)
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	defer func() { cancel(); cmd.Wait() }()
	reader := bufio.NewReaderSize(out, 128)
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return nil, err
	}
	pipe, err := connect(string(line[:len(line)-1]))
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			pipe.Close()
		}
	}()
	if err = pipe.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		return nil, err
	}
	// The existing Node handshake verifies both ends. Forward exactly its
	// fixed frames. No application data is consumed until the final OK.
	if _, err = io.CopyN(in, pipe, 32); err != nil {
		return nil, err
	}
	if _, err = io.CopyN(pipe, reader, 65); err != nil {
		return nil, err
	}
	if _, err = io.CopyN(in, pipe, 36); err != nil {
		return nil, err
	}
	var ack [2]byte
	if _, err = io.ReadFull(reader, ack[:]); err != nil || string(ack[:]) != "OK" {
		return nil, errors.New("host authentication failed")
	}
	if err = pipe.SetDeadline(time.Time{}); err != nil {
		return nil, err
	}
	ok = true
	return pipe, nil
}

func run() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir := filepath.Dir(exe)
	node, err := exec.LookPath("node")
	if err != nil {
		return err
	}
	args := os.Args[1:]
	if len(args) == 0 || args[0] != "serve" {
		args = append([]string{"serve"}, args...)
	}
	key := os.Getenv("MEMORIX_SHARED_STDIO")
	if filepath.IsAbs(key) && os.Getenv("MEMORIX_HEAP_MB") == "" {
		pipe, err := login(node, dir, args)
		if err == nil {
			defer pipe.Close()
			// Losing either peer ends this connection. Replaying an in-flight
			// operation on a new host could duplicate a committed write.
			done := make(chan struct{}, 2)
			go func() { io.Copy(pipe, os.Stdin); done <- struct{}{} }()
			go func() { io.Copy(os.Stdout, pipe); done <- struct{}{} }()
			<-done
			return nil
		}
		fmt.Fprintln(os.Stderr, "[memorix] native transport unavailable, using Node:", err)
	}
	cmd := exec.Command(node, append([]string{filepath.Join(dir, "index.js")}, args...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	configure(cmd)
	return cmd.Run()
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "[memorix]", err)
		os.Exit(1)
	}
}
