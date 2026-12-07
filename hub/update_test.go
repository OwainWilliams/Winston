package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestNewer(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{{"1.0.1", "1.0.0", true}, {"1.10.0", "1.9.3", true}, {"v2.0.0", "1.9.9", true}, {"1.0.0", "1.0.0", false},
		{"1.0.0", "1.0.1", false}, {"1.1", "1.0.5", true}, {"1.0.0", "0.0.37", true}} {
		if got := newer(c.a, c.b); got != c.want {
			t.Errorf("newer(%q, %q) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}

func TestCheckFindsOnlyOurInstaller(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"tag_name":"v1.2.0","assets":[
			{"name":"Winston-Setup.exe","browser_download_url":"https://evil.example/Winston-Setup.exe"},
			{"name":"notes.txt","browser_download_url":"` + downloadPrefix + `1.2.0/notes.txt"},
			{"name":"Winston-Setup.exe","browser_download_url":"` + downloadPrefix + `1.2.0/Winston-Setup.exe","digest":"sha256:abc"}]}`))
	}))
	defer srv.Close()
	old, oldVersion := releaseAPI, version
	releaseAPI, version = srv.URL, "1.1.0"
	defer func() { releaseAPI, version = old, oldVersion }()

	u := &Updater{installed: true}
	u.check()
	st := u.status()
	if st["latest"] != "1.2.0" || st["available"] != true || st["can_install"] != true {
		t.Fatalf("unexpected status: %v", st)
	}
	if u.url != downloadPrefix+"1.2.0/Winston-Setup.exe" || u.digest != "sha256:abc" {
		t.Fatalf("picked the wrong file: %s", u.url)
	}
	version = "1.2.0"
	if u.status()["available"] != false {
		t.Fatal("the same version should not count as an update")
	}
	version = "dev"
	if u.status()["available"] != false {
		t.Fatal("running from source should never offer an update")
	}
}

func TestDownloadRefusesOtherSitesAndWrongFiles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "setup.exe")
	if err := download("https://evil.example/Winston-Setup.exe", path, ""); err == nil {
		t.Fatal("a download from elsewhere should be refused")
	}
	if _, err := os.Stat(path); err == nil {
		t.Fatal("nothing should have been saved")
	}
}

func TestFetchChecksTheFingerprint(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("installer")) }))
	defer srv.Close()
	sum := sha256.Sum256([]byte("installer"))
	path := filepath.Join(t.TempDir(), "setup.exe")
	if err := fetchTo(srv.URL, path, "sha256:"+hex.EncodeToString(sum[:])); err != nil {
		t.Fatalf("a matching file should be kept: %v", err)
	}
	if err := fetchTo(srv.URL, path, "sha256:0000"); err == nil {
		t.Fatal("a file that does not match should be refused")
	}
	if _, err := os.Stat(path); err == nil {
		t.Fatal("the mismatched file should have been removed")
	}
}
