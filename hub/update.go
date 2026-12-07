package main

// Updates: checks GitHub for a newer release and installs it when asked.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// version is set when the installer is built. From source it stays "dev".
var version = "dev"

var releaseAPI = "https://api.github.com/repos/OwainWilliams/Winston/releases/latest"

// Installers are only ever taken from this project's own releases.
const downloadPrefix = "https://github.com/OwainWilliams/Winston/releases/download/"

type Updater struct {
	app       *App
	installed bool // false when running from source, where there is nothing to replace
	quit      func()

	mu         sync.Mutex
	latest     string
	url        string
	digest     string // "sha256:..." when GitHub provides one
	checked    time.Time
	err        string
	installing bool
}

// newer reports whether version a is later than b, comparing 1.10.0 > 1.9.3 by number.
func newer(a, b string) bool {
	pa, pb := strings.Split(strings.TrimPrefix(a, "v"), "."), strings.Split(strings.TrimPrefix(b, "v"), ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			return x > y
		}
	}
	return false
}

// check asks GitHub for the latest release.
func (u *Updater) check() {
	latest, url, digest, err := latestRelease()
	u.mu.Lock()
	defer u.mu.Unlock()
	u.checked, u.err = time.Now(), ""
	if err != nil {
		u.err = err.Error()
		return
	}
	u.latest, u.url, u.digest = latest, url, digest
}

func latestRelease() (latest, url, digest string, err error) {
	req, _ := http.NewRequest("GET", releaseAPI, nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "Winston")
	resp, err := httpClient.Do(req)
	if err != nil {
		return "", "", "", errors.New("could not reach GitHub")
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 {
		return "", "", "", nil // nothing has been released yet
	}
	if resp.StatusCode != 200 {
		return "", "", "", fmt.Errorf("GitHub answered %d", resp.StatusCode)
	}
	var rel struct {
		TagName string `json:"tag_name"`
		Assets  []struct {
			Name   string `json:"name"`
			URL    string `json:"browser_download_url"`
			Digest string `json:"digest"`
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return "", "", "", errors.New("could not read GitHub's answer")
	}
	for _, a := range rel.Assets {
		if a.Name == "Winston-Setup.exe" && strings.HasPrefix(a.URL, downloadPrefix) {
			url, digest = a.URL, a.Digest
		}
	}
	return strings.TrimPrefix(rel.TagName, "v"), url, digest, nil
}

// status is what the dashboard shows. Call with the lock held.
func (u *Updater) status() map[string]any {
	available := u.latest != "" && u.url != "" && version != "dev" && newer(u.latest, version)
	out := map[string]any{"version": version, "latest": u.latest, "available": available,
		"can_install": available && u.installed, "installing": u.installing, "error": u.err}
	if !u.checked.IsZero() {
		out["checked"] = u.checked.Unix()
	}
	return out
}

// install downloads the new installer, checks it, starts it and stops Winston
// so its files can be replaced. The installer starts Winston again.
func (u *Updater) install() {
	u.mu.Lock()
	url, digest, latest := u.url, u.digest, u.latest
	u.mu.Unlock()

	err := func() error {
		path := filepath.Join(os.TempDir(), "Winston-Setup-"+latest+".exe")
		if err := download(url, path, digest); err != nil {
			return err
		}
		return runInstaller(path)
	}()

	u.mu.Lock()
	defer u.mu.Unlock()
	if err != nil {
		u.installing, u.err = false, "The update did not install: "+err.Error()
		log.Println(u.err)
		return
	}
	time.AfterFunc(1500*time.Millisecond, u.quit)
}

func download(url, path, digest string) error {
	if !strings.HasPrefix(url, downloadPrefix) {
		return errors.New("the download is not from Winston's releases")
	}
	return fetchTo(url, path, digest)
}

// fetchTo saves a file and checks it against the fingerprint GitHub published for it.
func fetchTo(url, path, digest string) error {
	client := &http.Client{Timeout: 10 * time.Minute}
	resp, err := client.Get(url)
	if err != nil {
		return errors.New("could not download the update")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("the download answered %d", resp.StatusCode)
	}
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	sum := sha256.New()
	_, err = io.Copy(io.MultiWriter(file, sum), resp.Body)
	file.Close()
	if err != nil {
		return errors.New("the download was cut off")
	}
	// GitHub publishes a fingerprint for each release file; make sure ours matches.
	if want, ok := strings.CutPrefix(digest, "sha256:"); ok && want != hex.EncodeToString(sum.Sum(nil)) {
		os.Remove(path)
		return errors.New("the download does not match the release")
	}
	return nil
}

// loop checks shortly after start and then once a day.
func (u *Updater) loop() {
	time.Sleep(30 * time.Second)
	for {
		u.check()
		time.Sleep(24 * time.Hour)
	}
}

func (u *Updater) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/update", func(w http.ResponseWriter, r *http.Request) {
		u.mu.Lock()
		defer u.mu.Unlock()
		reply(w, 200, u.status())
	})
	mux.HandleFunc("POST /api/update/check", func(w http.ResponseWriter, r *http.Request) {
		u.check()
		u.mu.Lock()
		defer u.mu.Unlock()
		reply(w, 200, u.status())
	})
	mux.HandleFunc("POST /api/update/install", func(w http.ResponseWriter, r *http.Request) {
		u.mu.Lock()
		defer u.mu.Unlock()
		if u.installing {
			reply(w, 200, u.status())
			return
		}
		if u.status()["can_install"] != true {
			fail(w, 400, errors.New("there is no update to install"))
			return
		}
		u.installing, u.err = true, ""
		go u.install()
		reply(w, 200, u.status())
	})
}
