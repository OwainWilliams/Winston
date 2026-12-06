package main

// Keeps the hub's API private to Winston's own dashboard.

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
)

// newToken makes a fresh random secret each time the hub starts and leaves it
// in the user's own data folder, where the dashboard reads it.
func newToken(dir string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := hex.EncodeToString(raw)
	return token, os.WriteFile(filepath.Join(dir, "hub-token"), []byte(token), 0o600)
}

// guard turns away two kinds of caller:
//   - anything addressed to a name other than this PC, which is how a hostile
//     website can trick a browser into reading a local service
//   - anything without the secret, such as a web page or another user's program
func guard(next http.Handler, token string, hosts ...string) http.Handler {
	allowed := map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true}
	for _, h := range hosts {
		allowed[h] = true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(r.Host); err == nil {
			host = h
		}
		if !allowed[host] {
			fail(w, 403, errors.New("this address is not allowed"))
			return
		}
		given := r.Header.Get("Authorization")
		if subtle.ConstantTimeCompare([]byte(given), []byte("Bearer "+token)) != 1 {
			fail(w, 401, errors.New("missing or wrong hub token"))
			return
		}
		next.ServeHTTP(w, r)
	})
}
