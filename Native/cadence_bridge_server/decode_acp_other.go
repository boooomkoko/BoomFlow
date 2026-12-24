//go:build !windows

package main

func decodeOSANSI(s string) string {
	return s
}
