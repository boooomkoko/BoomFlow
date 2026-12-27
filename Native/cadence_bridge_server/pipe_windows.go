//go:build windows

package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const (
	pipeAccessDuplex          = 0x00000003
	fileFlagOverlapped        = 0x40000000
	fileFlagFirstPipeInstance = 0x00080000

	pipeTypeByte            = 0x00000000
	pipeReadModeByte        = 0x00000000
	pipeWait                = 0x00000000
	pipeRejectRemoteClients = 0x00000008
	pipeUnlimitedInstances  = 255
	pipeBufferSize          = 65536
	pipeDefaultTimeoutMs    = 5000

	sddlRevision1           = 1
	seKernelObject          = 6
	daclSecurityInformation = 0x00000004

	waitObject0 = 0x00000000
	waitTimeout = 0x00000102
	waitFailed  = 0xFFFFFFFF
	winInfinite = 0xFFFFFFFF

	securitySQOSPresent    = 0x00100000
	securityIdentification = 0x00010000

	errAccessDenied     = syscall.Errno(5)
	errBrokenPipe       = syscall.Errno(109)
	errPipeBusy         = syscall.Errno(231)
	errNoData           = syscall.Errno(232)
	errPipeNotConnected = syscall.Errno(233)
	errPipeConnected    = syscall.Errno(535)
	errOperationAborted = syscall.Errno(995)
	errIOPending        = syscall.Errno(997)
	errNotFound         = syscall.Errno(1168)
)

var (
	modAdvapi32 = syscall.NewLazyDLL("advapi32.dll")

	procConvertStringSecurityDescriptorToSecurityDescriptorW = modAdvapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	procConvertSecurityDescriptorToStringSecurityDescriptorW = modAdvapi32.NewProc("ConvertSecurityDescriptorToStringSecurityDescriptorW")
	procGetSecurityInfo                                      = modAdvapi32.NewProc("GetSecurityInfo")

	procCreateNamedPipeW     = modKernel32.NewProc("CreateNamedPipeW")
	procConnectNamedPipe     = modKernel32.NewProc("ConnectNamedPipe")
	procDisconnectNamedPipe  = modKernel32.NewProc("DisconnectNamedPipe")
	procWaitNamedPipeW       = modKernel32.NewProc("WaitNamedPipeW")
	procCreateEventW         = modKernel32.NewProc("CreateEventW")
	procSetEvent             = modKernel32.NewProc("SetEvent")
	procResetEvent           = modKernel32.NewProc("ResetEvent")
	procWaitForMultipleObjs  = modKernel32.NewProc("WaitForMultipleObjects")
	procGetOverlappedResult  = modKernel32.NewProc("GetOverlappedResult")
	procCancelIoEx           = modKernel32.NewProc("CancelIoEx")
)

func pipeSupported() bool {
	return true
}

// currentUserSID retrieves the current process user SID via OpenCurrentProcessToken,
// GetTokenInformation(TokenUser), and ConvertSidToStringSidW (stdlib syscall).
func currentUserSID() (string, error) {
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return "", fmt.Errorf("open current process token: %w", err)
	}
	defer token.Close()

	tu, err := token.GetTokenUser()
	if err != nil {
		return "", fmt.Errorf("get token user: %w", err)
	}
	if tu == nil || tu.User.Sid == nil {
		return "", errors.New("token user SID is nil")
	}
	sidStr, err := tu.User.Sid.String()
	if err != nil {
		return "", fmt.Errorf("convert SID to string: %w", err)
	}
	return sidStr, nil
}

// buildUserOnlySDDL produces a Protected DACL granting full access ONLY to the
// current user SID, LocalSystem (SY), and Built-in Administrators (BA).
func buildUserOnlySDDL(userSID string) string {
	return fmt.Sprintf("D:P(A;;GA;;;%s)(A;;GA;;;SY)(A;;GA;;;BA)", userSID)
}

func defaultPipeName(mode string) string {
	sid, err := currentUserSID()
	if err != nil || sid == "" {
		return ""
	}
	return fmt.Sprintf(`\\.\pipe\boomflow-%s-%s-%d`, sid, mode, os.Getpid())
}

func createManualResetEvent() (syscall.Handle, error) {
	r1, _, err := procCreateEventW.Call(0, 1, 0, 0)
	if r1 == 0 {
		return syscall.InvalidHandle, fmt.Errorf("CreateEventW: %w", err)
	}
	return syscall.Handle(r1), nil
}

func setWinEvent(h syscall.Handle) {
	_, _, _ = procSetEvent.Call(uintptr(h))
}

func resetWinEvent(h syscall.Handle) {
	_, _, _ = procResetEvent.Call(uintptr(h))
}

func cancelHandleIO(h syscall.Handle, ov *syscall.Overlapped) {
	var ovPtr uintptr
	if ov != nil {
		ovPtr = uintptr(unsafe.Pointer(ov))
	}
	_, _, _ = procCancelIoEx.Call(uintptr(h), ovPtr)
}

func getOverlappedResult(h syscall.Handle, ov *syscall.Overlapped, wait bool) (uint32, error) {
	var transferred uint32
	var waitFlag uintptr
	if wait {
		waitFlag = 1
	}
	r1, _, err := procGetOverlappedResult.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(ov)),
		uintptr(unsafe.Pointer(&transferred)),
		waitFlag,
	)
	if r1 == 0 {
		return transferred, err
	}
	return transferred, nil
}

func waitForTwoEvents(ev1, ev2 syscall.Handle, timeoutMs uint32) (uint32, error) {
	handles := [2]syscall.Handle{ev1, ev2}
	r1, _, err := procWaitForMultipleObjs.Call(
		2,
		uintptr(unsafe.Pointer(&handles[0])),
		0,
		uintptr(timeoutMs),
	)
	if uint32(r1) == waitFailed {
		return waitFailed, err
	}
	return uint32(r1), nil
}

func deadlineToTimeoutMs(deadlineNs int64) (uint32, bool) {
	if deadlineNs <= 0 {
		return winInfinite, false
	}
	rem := time.Until(time.Unix(0, deadlineNs))
	if rem <= 0 {
		return 0, true
	}
	ms := rem.Milliseconds()
	if rem > 0 && ms == 0 {
		ms = 1
	}
	if ms > int64(winInfinite-1) {
		return winInfinite - 1, false
	}
	return uint32(ms), false
}

func createSecurityDescriptorFromSDDL(sddl string) (uintptr, error) {
	sddlPtr, err := syscall.UTF16PtrFromString(sddl)
	if err != nil {
		return 0, err
	}
	var sd uintptr
	var sdSize uint32
	r1, _, callErr := procConvertStringSecurityDescriptorToSecurityDescriptorW.Call(
		uintptr(unsafe.Pointer(sddlPtr)),
		uintptr(sddlRevision1),
		uintptr(unsafe.Pointer(&sd)),
		uintptr(unsafe.Pointer(&sdSize)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("ConvertStringSecurityDescriptorToSecurityDescriptorW: %w", callErr)
	}
	return sd, nil
}

func inspectHandleSDDL(h syscall.Handle) (string, error) {
	var sd *byte
	r1, _, _ := procGetSecurityInfo.Call(
		uintptr(h),
		uintptr(seKernelObject),
		uintptr(daclSecurityInformation),
		0,
		0,
		0,
		0,
		uintptr(unsafe.Pointer(&sd)),
	)
	if r1 != 0 {
		return "", fmt.Errorf("GetSecurityInfo: %w", syscall.Errno(r1))
	}
	defer func() {
		if sd != nil {
			_, _ = syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(sd))))
		}
	}()

	var strPtr *uint16
	var strLen uint32
	r2, _, err := procConvertSecurityDescriptorToStringSecurityDescriptorW.Call(
		uintptr(unsafe.Pointer(sd)),
		uintptr(sddlRevision1),
		uintptr(daclSecurityInformation),
		uintptr(unsafe.Pointer(&strPtr)),
		uintptr(unsafe.Pointer(&strLen)),
	)
	if r2 == 0 {
		return "", fmt.Errorf("ConvertSecurityDescriptorToStringSecurityDescriptorW: %w", err)
	}
	defer func() {
		if strPtr != nil {
			_, _ = syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(strPtr))))
		}
	}()

	return utf16PtrToString(strPtr, int(strLen)), nil
}

func utf16PtrToString(p *uint16, hintLen int) string {
	if p == nil {
		return ""
	}
	maxLen := hintLen + 1
	if maxLen <= 1 {
		maxLen = 4096
	}
	slice := unsafe.Slice(p, maxLen)
	n := 0
	for n < len(slice) && slice[n] != 0 {
		n++
	}
	return string(utf16.Decode(slice[:n]))
}

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

type pipeTimeoutError struct{}

func (pipeTimeoutError) Error() string   { return "named pipe i/o timeout" }
func (pipeTimeoutError) Timeout() bool   { return true }
func (pipeTimeoutError) Temporary() bool { return true }

type pipeListener struct {
	pipeName string
	sddl     string

	mu                 sync.Mutex
	closed             bool
	nextHandle         syscall.Handle
	activeAcceptHandle syscall.Handle

	closeEvent  syscall.Handle
	acceptEvent syscall.Handle
	acceptOv    syscall.Overlapped
	acceptWG    sync.WaitGroup
}

func createNamedPipeInstance(pipeName, sddl string, firstInstance bool) (syscall.Handle, error) {
	namePtr, err := syscall.UTF16PtrFromString(pipeName)
	if err != nil {
		return syscall.InvalidHandle, err
	}
	sd, err := createSecurityDescriptorFromSDDL(sddl)
	if err != nil {
		return syscall.InvalidHandle, err
	}
	defer func() {
		if sd != 0 {
			_, _ = syscall.LocalFree(syscall.Handle(sd))
		}
	}()

	sa := syscall.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(syscall.SecurityAttributes{})),
		SecurityDescriptor: sd,
		InheritHandle:      0,
	}

	openMode := uint32(pipeAccessDuplex | fileFlagOverlapped)
	if firstInstance {
		openMode |= fileFlagFirstPipeInstance
	}
	pipeMode := uint32(pipeTypeByte | pipeReadModeByte | pipeWait | pipeRejectRemoteClients)

	r1, _, callErr := procCreateNamedPipeW.Call(
		uintptr(unsafe.Pointer(namePtr)),
		uintptr(openMode),
		uintptr(pipeMode),
		uintptr(pipeUnlimitedInstances),
		uintptr(pipeBufferSize),
		uintptr(pipeBufferSize),
		uintptr(pipeDefaultTimeoutMs),
		uintptr(unsafe.Pointer(&sa)),
	)
	runtime.KeepAlive(sa)
	runtime.KeepAlive(namePtr)

	h := syscall.Handle(r1)
	if h == syscall.InvalidHandle {
		return syscall.InvalidHandle, fmt.Errorf("CreateNamedPipeW(%s): %w", pipeName, callErr)
	}
	return h, nil
}

// listenNamedPipe creates a Windows Named Pipe listener with a Protected SID DACL
// and FILE_FLAG_FIRST_PIPE_INSTANCE enforced on the initial instance.
func listenNamedPipe(pipeName string) (net.Listener, error) {
	if pipeName == "" {
		return nil, errors.New("empty named pipe name")
	}
	userSID, err := currentUserSID()
	if err != nil {
		return nil, err
	}
	sddl := buildUserOnlySDDL(userSID)

	firstHandle, err := createNamedPipeInstance(pipeName, sddl, true)
	if err != nil {
		return nil, err
	}

	closeEv, err := createManualResetEvent()
	if err != nil {
		_ = syscall.CloseHandle(firstHandle)
		return nil, err
	}
	acceptEv, err := createManualResetEvent()
	if err != nil {
		_ = syscall.CloseHandle(closeEv)
		_ = syscall.CloseHandle(firstHandle)
		return nil, err
	}

	return &pipeListener{
		pipeName:           pipeName,
		sddl:               sddl,
		nextHandle:         firstHandle,
		activeAcceptHandle: syscall.InvalidHandle,
		closeEvent:         closeEv,
		acceptEvent:        acceptEv,
	}, nil
}

func (l *pipeListener) Addr() net.Addr {
	return pipeAddr(l.pipeName)
}

func (l *pipeListener) inspectKernelSDDL() (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return "", net.ErrClosed
	}
	h := l.nextHandle
	if h == syscall.InvalidHandle {
		h = l.activeAcceptHandle
	}
	if h == syscall.InvalidHandle {
		return "", errors.New("no active pipe handle to inspect")
	}
	return inspectHandleSDDL(h)
}

func (l *pipeListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, net.ErrClosed
	}
	h := l.nextHandle
	l.nextHandle = syscall.InvalidHandle
	if h == syscall.InvalidHandle {
		var err error
		h, err = createNamedPipeInstance(l.pipeName, l.sddl, false)
		if err != nil {
			l.mu.Unlock()
			return nil, err
		}
	}
	l.activeAcceptHandle = h
	l.acceptWG.Add(1)
	l.mu.Unlock()

	clearActive := func() {
		l.mu.Lock()
		if l.activeAcceptHandle == h {
			l.activeAcceptHandle = syscall.InvalidHandle
		}
		l.mu.Unlock()
		l.acceptWG.Done()
	}

	resetWinEvent(l.acceptEvent)
	l.acceptOv = syscall.Overlapped{HEvent: l.acceptEvent}

	r1, _, callErr := procConnectNamedPipe.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(&l.acceptOv)),
	)
	if r1 == 0 {
		switch callErr {
		case errPipeConnected:
			// Client connected between CreateNamedPipeW and ConnectNamedPipe.
		case errIOPending:
			waitRes, waitErr := waitForTwoEvents(l.acceptEvent, l.closeEvent, winInfinite)
			if waitErr != nil {
				cancelHandleIO(h, &l.acceptOv)
				_, _ = getOverlappedResult(h, &l.acceptOv, true)
				_ = syscall.CloseHandle(h)
				clearActive()
				return nil, waitErr
			}
			if waitRes == waitObject0+1 {
				cancelHandleIO(h, &l.acceptOv)
				_, _ = getOverlappedResult(h, &l.acceptOv, true)
				_ = syscall.CloseHandle(h)
				clearActive()
				return nil, net.ErrClosed
			}
			if _, ovErr := getOverlappedResult(h, &l.acceptOv, false); ovErr != nil {
				_ = syscall.CloseHandle(h)
				clearActive()
				if ovErr == errOperationAborted {
					return nil, net.ErrClosed
				}
				return nil, ovErr
			}
		default:
			_ = syscall.CloseHandle(h)
			clearActive()
			return nil, fmt.Errorf("ConnectNamedPipe: %w", callErr)
		}
	}

	// Pre-create the next pipe instance WITHOUT FILE_FLAG_FIRST_PIPE_INSTANCE
	// while the listener is still open so concurrent/subsequent clients never hit
	// ERROR_FILE_NOT_FOUND or ERROR_PIPE_BUSY.
	l.mu.Lock()
	closedNow := l.closed
	if l.activeAcceptHandle == h {
		l.activeAcceptHandle = syscall.InvalidHandle
	}
	var precreateErr error
	if !closedNow && l.nextHandle == syscall.InvalidHandle {
		nh, err := createNamedPipeInstance(l.pipeName, l.sddl, false)
		if err != nil {
			precreateErr = err
		} else {
			l.nextHandle = nh
		}
	}
	l.mu.Unlock()
	l.acceptWG.Done()

	if closedNow {
		_, _, _ = procDisconnectNamedPipe.Call(uintptr(h))
		_ = syscall.CloseHandle(h)
		return nil, net.ErrClosed
	}
	_ = precreateErr

	conn, err := newPipeConn(h, l.pipeName, true)
	if err != nil {
		_, _, _ = procDisconnectNamedPipe.Call(uintptr(h))
		_ = syscall.CloseHandle(h)
		return nil, err
	}
	return conn, nil
}

func (l *pipeListener) Close() error {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil
	}
	l.closed = true
	activeH := l.activeAcceptHandle
	pendingH := l.nextHandle
	l.nextHandle = syscall.InvalidHandle
	setWinEvent(l.closeEvent)
	l.mu.Unlock()

	if activeH != syscall.InvalidHandle {
		cancelHandleIO(activeH, nil)
	}
	if pendingH != syscall.InvalidHandle {
		_ = syscall.CloseHandle(pendingH)
	}
	l.acceptWG.Wait()

	if l.closeEvent != syscall.InvalidHandle {
		_ = syscall.CloseHandle(l.closeEvent)
		l.closeEvent = syscall.InvalidHandle
	}
	if l.acceptEvent != syscall.InvalidHandle {
		_ = syscall.CloseHandle(l.acceptEvent)
		l.acceptEvent = syscall.InvalidHandle
	}
	return nil
}

type pipeConn struct {
	handle   syscall.Handle
	pipeName string
	isServer bool

	stateMu sync.Mutex
	closed  bool
	ioWG    sync.WaitGroup

	readMu     sync.Mutex
	writeMu    sync.Mutex
	closeEvent syscall.Handle
	readEvent  syscall.Handle
	writeEvent syscall.Handle
	readOv     syscall.Overlapped
	writeOv    syscall.Overlapped

	readDeadlineNs  atomic.Int64
	writeDeadlineNs atomic.Int64
}

func newPipeConn(h syscall.Handle, pipeName string, isServer bool) (*pipeConn, error) {
	closeEv, err := createManualResetEvent()
	if err != nil {
		return nil, err
	}
	readEv, err := createManualResetEvent()
	if err != nil {
		_ = syscall.CloseHandle(closeEv)
		return nil, err
	}
	writeEv, err := createManualResetEvent()
	if err != nil {
		_ = syscall.CloseHandle(readEv)
		_ = syscall.CloseHandle(closeEv)
		return nil, err
	}
	return &pipeConn{
		handle:     h,
		pipeName:   pipeName,
		isServer:   isServer,
		closeEvent: closeEv,
		readEvent:  readEv,
		writeEvent: writeEv,
	}, nil
}

func (c *pipeConn) beginIO() bool {
	c.stateMu.Lock()
	defer c.stateMu.Unlock()
	if c.closed {
		return false
	}
	c.ioWG.Add(1)
	return true
}

func (c *pipeConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	c.readMu.Lock()
	defer c.readMu.Unlock()

	if !c.beginIO() {
		return 0, net.ErrClosed
	}
	defer c.ioWG.Done()

	timeoutMs, expired := deadlineToTimeoutMs(c.readDeadlineNs.Load())
	if expired {
		return 0, pipeTimeoutError{}
	}

	resetWinEvent(c.readEvent)
	c.readOv = syscall.Overlapped{HEvent: c.readEvent}
	var done uint32

	err := syscall.ReadFile(c.handle, p, &done, &c.readOv)
	if err == nil {
		runtime.KeepAlive(p)
		runtime.KeepAlive(c)
		if done == 0 {
			return 0, io.EOF
		}
		return int(done), nil
	}
	if err == errBrokenPipe || err == errPipeNotConnected {
		return 0, io.EOF
	}
	if err != errIOPending {
		return 0, err
	}

	waitRes, waitErr := waitForTwoEvents(c.readEvent, c.closeEvent, timeoutMs)
	if waitErr != nil {
		cancelHandleIO(c.handle, &c.readOv)
		_, _ = getOverlappedResult(c.handle, &c.readOv, true)
		runtime.KeepAlive(p)
		runtime.KeepAlive(c)
		return 0, waitErr
	}

	switch waitRes {
	case waitObject0:
		n, ovErr := getOverlappedResult(c.handle, &c.readOv, false)
		runtime.KeepAlive(p)
		runtime.KeepAlive(c)
		if ovErr != nil {
			if ovErr == errBrokenPipe || ovErr == errPipeNotConnected {
				return int(n), io.EOF
			}
			if ovErr == errOperationAborted {
				return 0, net.ErrClosed
			}
			return int(n), ovErr
		}
		if n == 0 {
			return 0, io.EOF
		}
		return int(n), nil
	case waitObject0 + 1:
		cancelHandleIO(c.handle, &c.readOv)
		_, _ = getOverlappedResult(c.handle, &c.readOv, true)
		runtime.KeepAlive(p)
		runtime.KeepAlive(c)
		return 0, net.ErrClosed
	case waitTimeout:
		cancelHandleIO(c.handle, &c.readOv)
		n, ovErr := getOverlappedResult(c.handle, &c.readOv, true)
		runtime.KeepAlive(p)
		runtime.KeepAlive(c)
		if ovErr == nil && n > 0 {
			return int(n), nil
		}
		return 0, pipeTimeoutError{}
	default:
		cancelHandleIO(c.handle, &c.readOv)
		_, _ = getOverlappedResult(c.handle, &c.readOv, true)
		runtime.KeepAlive(p)
		runtime.KeepAlive(c)
		return 0, fmt.Errorf("unexpected WaitForMultipleObjects result: %d", waitRes)
	}
}

func (c *pipeConn) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if !c.beginIO() {
		return 0, net.ErrClosed
	}
	defer c.ioWG.Done()

	total := 0
	for total < len(p) {
		timeoutMs, expired := deadlineToTimeoutMs(c.writeDeadlineNs.Load())
		if expired {
			return total, pipeTimeoutError{}
		}

		chunk := p[total:]
		resetWinEvent(c.writeEvent)
		c.writeOv = syscall.Overlapped{HEvent: c.writeEvent}
		var done uint32

		err := syscall.WriteFile(c.handle, chunk, &done, &c.writeOv)
		if err == nil {
			runtime.KeepAlive(chunk)
			runtime.KeepAlive(c)
			total += int(done)
			continue
		}
		if err == errBrokenPipe || err == errNoData || err == errPipeNotConnected {
			return total, io.ErrClosedPipe
		}
		if err != errIOPending {
			return total, err
		}

		waitRes, waitErr := waitForTwoEvents(c.writeEvent, c.closeEvent, timeoutMs)
		if waitErr != nil {
			cancelHandleIO(c.handle, &c.writeOv)
			_, _ = getOverlappedResult(c.handle, &c.writeOv, true)
			runtime.KeepAlive(chunk)
			runtime.KeepAlive(c)
			return total, waitErr
		}

		switch waitRes {
		case waitObject0:
			n, ovErr := getOverlappedResult(c.handle, &c.writeOv, false)
			runtime.KeepAlive(chunk)
			runtime.KeepAlive(c)
			total += int(n)
			if ovErr != nil {
				if ovErr == errBrokenPipe || ovErr == errNoData || ovErr == errPipeNotConnected {
					return total, io.ErrClosedPipe
				}
				if ovErr == errOperationAborted {
					return total, net.ErrClosed
				}
				return total, ovErr
			}
		case waitObject0 + 1:
			cancelHandleIO(c.handle, &c.writeOv)
			_, _ = getOverlappedResult(c.handle, &c.writeOv, true)
			runtime.KeepAlive(chunk)
			runtime.KeepAlive(c)
			return total, net.ErrClosed
		case waitTimeout:
			cancelHandleIO(c.handle, &c.writeOv)
			n, ovErr := getOverlappedResult(c.handle, &c.writeOv, true)
			runtime.KeepAlive(chunk)
			runtime.KeepAlive(c)
			if ovErr == nil && n > 0 {
				total += int(n)
				continue
			}
			return total, pipeTimeoutError{}
		default:
			cancelHandleIO(c.handle, &c.writeOv)
			_, _ = getOverlappedResult(c.handle, &c.writeOv, true)
			runtime.KeepAlive(chunk)
			runtime.KeepAlive(c)
			return total, fmt.Errorf("unexpected WaitForMultipleObjects result: %d", waitRes)
		}
	}
	return total, nil
}

func (c *pipeConn) Close() error {
	c.stateMu.Lock()
	if c.closed {
		c.stateMu.Unlock()
		return nil
	}
	c.closed = true
	setWinEvent(c.closeEvent)
	c.stateMu.Unlock()

	cancelHandleIO(c.handle, nil)
	c.ioWG.Wait()

	if c.isServer {
		_, _, _ = procDisconnectNamedPipe.Call(uintptr(c.handle))
	}
	_ = syscall.CloseHandle(c.handle)
	_ = syscall.CloseHandle(c.readEvent)
	_ = syscall.CloseHandle(c.writeEvent)
	_ = syscall.CloseHandle(c.closeEvent)
	return nil
}

func (c *pipeConn) LocalAddr() net.Addr  { return pipeAddr(c.pipeName) }
func (c *pipeConn) RemoteAddr() net.Addr { return pipeAddr(c.pipeName) }

func (c *pipeConn) SetDeadline(t time.Time) error {
	_ = c.SetReadDeadline(t)
	_ = c.SetWriteDeadline(t)
	return nil
}

func (c *pipeConn) SetReadDeadline(t time.Time) error {
	if t.IsZero() {
		c.readDeadlineNs.Store(0)
	} else {
		c.readDeadlineNs.Store(t.UnixNano())
	}
	return nil
}

func (c *pipeConn) SetWriteDeadline(t time.Time) error {
	if t.IsZero() {
		c.writeDeadlineNs.Store(0)
	} else {
		c.writeDeadlineNs.Store(t.UnixNano())
	}
	return nil
}

// dialNamedPipe connects to a Windows Named Pipe using overlapped full-duplex I/O
// and SECURITY_IDENTIFICATION impersonation cap.
func dialNamedPipe(pipeName string, timeout time.Duration) (net.Conn, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	namePtr, err := syscall.UTF16PtrFromString(pipeName)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)

	for {
		h, err := syscall.CreateFile(
			namePtr,
			syscall.GENERIC_READ|syscall.GENERIC_WRITE,
			0,
			nil,
			syscall.OPEN_EXISTING,
			fileFlagOverlapped|securitySQOSPresent|securityIdentification,
			0,
		)
		if err == nil {
			conn, cErr := newPipeConn(h, pipeName, false)
			if cErr != nil {
				_ = syscall.CloseHandle(h)
				return nil, cErr
			}
			return conn, nil
		}

		if err != errPipeBusy && !errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
			return nil, fmt.Errorf("CreateFile(%s): %w", pipeName, err)
		}

		rem := time.Until(deadline)
		if rem <= 0 {
			return nil, fmt.Errorf("dial named pipe %s timed out: %w", pipeName, err)
		}
		if err == errPipeBusy {
			waitMs := uint32(rem.Milliseconds())
			if waitMs == 0 {
				waitMs = 1
			}
			_, _, _ = procWaitNamedPipeW.Call(uintptr(unsafe.Pointer(namePtr)), uintptr(waitMs))
		} else {
			time.Sleep(15 * time.Millisecond)
		}
	}
}

func inspectPipeListenerSDDL(ln net.Listener) (string, error) {
	pl, ok := ln.(*pipeListener)
	if !ok {
		return "", errors.New("not a Windows pipe listener")
	}
	return pl.inspectKernelSDDL()
}
