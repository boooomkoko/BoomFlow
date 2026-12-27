//go:build !windows

package main

import (
	"errors"
	"net"
	"time"
)

func pipeSupported() bool {
	return false
}

func currentUserSID() (string, error) {
	return "", errors.New("Windows SID unavailable on non-Windows platform")
}

func defaultMCPPipeName() (string, error) {
	return "", errors.New("Windows Named Pipe is only supported on Windows")
}

func validateLocalPipeName(pipeName string) error {
	return errors.New("Windows Named Pipe is only supported on Windows")
}

func dialNamedPipe(pipeName string, timeout time.Duration) (net.Conn, error) {
	return nil, errors.New("Windows Named Pipe is only supported on Windows")
}

func listenNamedPipe(pipeName string) (net.Listener, error) {
	return nil, errors.New("Windows Named Pipe is only supported on Windows")
}
