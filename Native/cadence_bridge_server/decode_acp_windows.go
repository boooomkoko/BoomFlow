//go:build windows

package main

import (
	"syscall"
	"unicode/utf16"
	"unicode/utf8"
	"unsafe"
)

var (
	modKernel32             = syscall.NewLazyDLL("kernel32.dll")
	procMultiByteToWideChar = modKernel32.NewProc("MultiByteToWideChar")
)

// decodeOSANSI converts raw non-UTF-8 Windows CP_ACP bytes (e.g. GBK / CP936 design names
// emitted by Allegro SKILL on Chinese Windows) to UTF-8 without external dependencies.
func decodeOSANSI(s string) string {
	if s == "" || utf8.ValidString(s) {
		return s
	}
	raw := []byte(s)
	const cpACP = 0
	n, _, _ := procMultiByteToWideChar.Call(
		uintptr(cpACP),
		0,
		uintptr(unsafe.Pointer(&raw[0])),
		uintptr(len(raw)),
		0,
		0,
	)
	if n == 0 {
		return s
	}
	buf := make([]uint16, n)
	written, _, _ := procMultiByteToWideChar.Call(
		uintptr(cpACP),
		0,
		uintptr(unsafe.Pointer(&raw[0])),
		uintptr(len(raw)),
		uintptr(unsafe.Pointer(&buf[0])),
		n,
	)
	if written == 0 {
		return s
	}
	return string(utf16.Decode(buf[:written]))
}
