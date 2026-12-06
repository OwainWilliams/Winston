//go:build !windows

package main

// Off Windows (for development) the sign-in file is only protected by file permissions.

func protect(plain []byte) ([]byte, error)    { return plain, nil }
func unprotect(secret []byte) ([]byte, error) { return secret, nil }
