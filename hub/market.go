package main

// The add-on market: the add-ons kept in Winston's own repository on GitHub,
// which can be installed, updated and removed from Settings.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Add-ons are only ever taken from this folder of this project.
var marketBase = "https://raw.githubusercontent.com/OwainWilliams/Winston/main/addons/"

// A file inside an add-on: plain names, folders allowed, nothing that climbs out.
var marketFile = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$`)

type MarketAddon struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Version     string   `json:"version"`
	Files       []string `json:"files"`
	Installed   bool     `json:"installed"`
	Update      bool     `json:"update"` // installed, and the market has a newer version
}

type Market struct {
	addons *Addons

	mu      sync.Mutex
	index   []MarketAddon
	fetched time.Time
	err     string
}

func newMarket(addons *Addons) *Market {
	// Lets a build be tested against a copy of the market on this PC.
	if v := os.Getenv("WINSTON_MARKET"); v != "" {
		marketBase = v
	}
	return &Market{addons: addons}
}

func marketGet(path string) ([]byte, error) {
	resp, err := httpClient.Get(marketBase + path)
	if err != nil {
		return nil, errors.New("could not reach GitHub")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("GitHub answered %d for %s", resp.StatusCode, path)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 5<<20+1))
	if err != nil || len(body) > 5<<20 {
		return nil, fmt.Errorf("%s could not be downloaded", path)
	}
	return body, nil
}

// list returns what the market offers, remembered for ten minutes (one minute
// after a failure), marked with what is installed here.
func (m *Market) list(fresh bool) ([]MarketAddon, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	keep := 10 * time.Minute
	if m.err != "" {
		keep = time.Minute
	}
	if fresh || time.Since(m.fetched) > keep {
		m.fetched, m.err = time.Now(), ""
		var found struct {
			Addons []MarketAddon `json:"addons"`
		}
		body, err := marketGet("index.json")
		if err == nil && json.Unmarshal(body, &found) != nil {
			err = errors.New("could not read the add-on list")
		}
		if err != nil {
			m.err = err.Error()
		} else {
			m.index = nil
			for _, a := range found.Addons {
				if addonID.MatchString(a.ID) && a.Name != "" && len(a.Files) > 0 {
					m.index = append(m.index, a)
				}
			}
		}
	}
	have := map[string]string{}
	installed := map[string]bool{}
	for _, a := range m.addons.list() {
		have[a.ID], installed[a.ID] = a.Version, true
	}
	out := []MarketAddon{}
	for _, a := range m.index {
		a.Installed = installed[a.ID]
		a.Update = a.Installed && newer(a.Version, have[a.ID])
		out = append(out, a)
	}
	return out, m.err
}

// install downloads an add-on's files and puts them in its folder. Everything is
// downloaded first, so a failure part-way leaves what was there untouched.
// Files the add-on saved for itself (a key, history) are not in the list and stay.
func (m *Market) install(id string) error {
	list, _ := m.list(false)
	var want *MarketAddon
	for i := range list {
		if list[i].ID == id {
			want = &list[i]
		}
	}
	if want == nil {
		return errors.New("that add-on is not in the market")
	}
	files := map[string][]byte{}
	for _, f := range want.Files {
		if !marketFile.MatchString(f) || strings.Contains(f, "..") {
			return fmt.Errorf("the add-on lists a file Winston will not install: %s", f)
		}
		body, err := marketGet(id + "/" + f)
		if err != nil {
			return err
		}
		files[f] = body
	}
	if files["addon.json"] == nil {
		return errors.New("the add-on has no addon.json")
	}
	dir := filepath.Join(m.addons.dir, id)
	for f, body := range files {
		path := filepath.Join(dir, filepath.FromSlash(f))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			return err
		}
	}
	m.addons.scan()
	return nil
}

func (m *Market) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/market", func(w http.ResponseWriter, r *http.Request) {
		list, err := m.list(r.URL.Query().Get("fresh") != "")
		reply(w, 200, map[string]any{"addons": list, "error": err})
	})
	mux.HandleFunc("POST /api/market/{id}/install", func(w http.ResponseWriter, r *http.Request) {
		if err := m.install(r.PathValue("id")); err != nil {
			fail(w, 400, err)
			return
		}
		reply(w, 200, map[string]bool{"ok": true})
	})
}
