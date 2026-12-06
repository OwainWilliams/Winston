package main

// On Windows the saved sign-in is encrypted with the Windows data protection
// API (DPAPI), so only your Windows user account can read it.

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

func blob(b []byte) *windows.DataBlob {
	if len(b) == 0 {
		return &windows.DataBlob{}
	}
	return &windows.DataBlob{Size: uint32(len(b)), Data: &b[0]}
}

func unblob(d windows.DataBlob) []byte {
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(d.Data)))
	return append([]byte(nil), unsafe.Slice(d.Data, d.Size)...)
}

func protect(plain []byte) ([]byte, error) {
	var out windows.DataBlob
	if err := windows.CryptProtectData(blob(plain), nil, nil, 0, nil, 0, &out); err != nil {
		return nil, err
	}
	return unblob(out), nil
}

func unprotect(secret []byte) ([]byte, error) {
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(blob(secret), nil, nil, 0, nil, 0, &out); err != nil {
		return nil, err
	}
	return unblob(out), nil
}
