package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const (
	proxyVersion      = "1.0.0"
	defaultTimeoutMs  = 30000
	defaultClientName = "stdio-client"
	tokenEnvVar       = "BOOMFLOW_MCP_TOKEN"
)

type proxyConfig struct {
	pipeName     string
	pipeExplicit bool
	httpURL      string
	token        string
	clientName   string
	timeout      time.Duration
	showVersion  bool
}

func parseFlags(args []string, getenv func(string) string) (proxyConfig, error) {
	fs := flag.NewFlagSet("boomflow-mcp-proxy", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	var (
		pipeFlag    string
		httpFlag    string
		tokenFlag   string
		clientFlag  string
		timeoutMs   int
		versionFlag bool
	)

	fs.StringVar(&pipeFlag, "pipe", "", `Named Pipe path (default: \\.\pipe\boomflow-<USER_SID>-mcp)`)
	fs.StringVar(&httpFlag, "http", "", "Optional loopback Streamable HTTP MCP endpoint (e.g. http://127.0.0.1:41937/mcp)")
	fs.StringVar(&tokenFlag, "token", "", "Bearer token for HTTP mode (falls back to BOOMFLOW_MCP_TOKEN)")
	fs.StringVar(&clientFlag, "client", defaultClientName, `MCP client identifier (e.g. "claude-code", "cursor", "antigravity")`)
	fs.IntVar(&timeoutMs, "timeout-ms", defaultTimeoutMs, "Per-request timeout in milliseconds")
	fs.BoolVar(&versionFlag, "version", false, "Print version and exit")

	if err := fs.Parse(args); err != nil {
		return proxyConfig{}, err
	}

	cfg := proxyConfig{
		showVersion: versionFlag,
	}
	if cfg.showVersion {
		return cfg, nil
	}

	if timeoutMs <= 0 {
		return proxyConfig{}, fmt.Errorf("--timeout-ms must be positive, got %d", timeoutMs)
	}
	cfg.timeout = time.Duration(timeoutMs) * time.Millisecond

	cfg.clientName = strings.TrimSpace(clientFlag)
	if cfg.clientName == "" {
		cfg.clientName = defaultClientName
	}

	cfg.token = strings.TrimSpace(tokenFlag)
	if cfg.token == "" && getenv != nil {
		cfg.token = strings.TrimSpace(getenv(tokenEnvVar))
	}

	cfg.httpURL = strings.TrimSpace(httpFlag)
	if cfg.httpURL != "" {
		parsed, err := validateLoopbackHTTPURL(cfg.httpURL)
		if err != nil {
			return proxyConfig{}, err
		}
		cfg.httpURL = parsed.String()
	}

	cfg.pipeName = strings.TrimSpace(pipeFlag)
	cfg.pipeExplicit = cfg.pipeName != ""

	if cfg.pipeExplicit {
		if err := validateLocalPipeName(cfg.pipeName); err != nil {
			return proxyConfig{}, err
		}
	} else if cfg.httpURL == "" {
		if !pipeSupported() {
			return proxyConfig{}, errors.New("Windows Named Pipe is unavailable on this platform; specify --http with a loopback URL")
		}
		defPipe, err := defaultMCPPipeName()
		if err != nil {
			return proxyConfig{}, fmt.Errorf("failed to resolve default MCP pipe name: %w", err)
		}
		cfg.pipeName = defPipe
	}

	return cfg, nil
}

func runCLI(args []string, stdin io.Reader, stdout io.Writer, stderr io.Writer, getenv func(string) string) int {
	cfg, err := parseFlags(args, getenv)
	if err != nil {
		fmt.Fprintf(stderr, "boomflow-mcp-proxy: %v\n", err)
		return 2
	}
	if cfg.showVersion {
		fmt.Fprintf(stdout, "boomflow-mcp-proxy %s\n", proxyVersion)
		return 0
	}

	engine, err := newProxyEngine(cfg, stdout, stderr)
	if err != nil {
		fmt.Fprintf(stderr, "boomflow-mcp-proxy: %v\n", err)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := engine.run(ctx, stdin); err != nil {
		fmt.Fprintf(stderr, "boomflow-mcp-proxy: %v\n", err)
		return 1
	}
	return 0
}

func main() {
	os.Exit(runCLI(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, os.Getenv))
}
