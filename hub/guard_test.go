package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestGuard(t *testing.T) {
	h := guard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }), "secret")
	try := func(host, auth string) int {
		r := httptest.NewRequest("POST", "/api/x", nil)
		r.Host = host
		if auth != "" {
			r.Header.Set("Authorization", auth)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	for _, c := range []struct {
		host, auth string
		want       int
	}{
		{"127.0.0.1:7374", "Bearer secret", 204},
		{"localhost:7374", "Bearer secret", 204},
		{"evil.example:7374", "Bearer secret", 403}, // DNS rebinding
		{"127.0.0.1:7374", "", 401},                 // a web page or another program
		{"127.0.0.1:7374", "Bearer wrong", 401},
	} {
		if got := try(c.host, c.auth); got != c.want {
			t.Errorf("host %q auth %q: got %d, want %d", c.host, c.auth, got, c.want)
		}
	}
}
