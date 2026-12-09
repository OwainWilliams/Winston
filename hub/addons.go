package main

// Add-ons: folders in the data directory that anyone can write, in any
// language. Each has an addon.json and a program Winston runs on a schedule.
// The program prints JSON and Winston draws it. See docs/ADDONS.md.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

type AddonSetting struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	Secret bool   `json:"secret"`
	// Link and LinkText show a clickable link under the label, for example
	// to the page where an API token is created.
	Link     string `json:"link,omitempty"`
	LinkText string `json:"link_text,omitempty"`
	Value    string `json:"value"` // filled for the dashboard; blank for secrets
	Set      bool   `json:"set"`
}

type AddonAction struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// AddonResult is what an add-on prints.
type AddonResult struct {
	Headline string          `json:"headline"`
	Detail   string          `json:"detail"`
	Level    string          `json:"level"` // ok, warn or bad
	Blocks   json.RawMessage `json:"blocks,omitempty"`
	Actions  []AddonAction   `json:"actions,omitempty"`
}

type Addon struct {
	ID           string         `json:"id"`
	Name         string         `json:"name"`
	Version      string         `json:"version"`
	Run          []string       `json:"run"`
	EveryMinutes int            `json:"every_minutes"`
	EverySeconds int            `json:"every_seconds"` // optional, at least 5; wins over every_minutes
	Settings     []AddonSetting `json:"settings"`
	Enabled      bool           `json:"enabled"`
	Result       *AddonResult   `json:"result"`
	Error        string         `json:"error"`
	LastRun      int64          `json:"last_run"`
	running      bool
}

// What we remember about each add-on between runs, stored encrypted.
type addonState struct {
	Enabled bool              `json:"enabled"`
	Values  map[string]string `json:"values"`
}

type Addons struct {
	app    *App
	dir    string
	mu     sync.Mutex
	addons map[string]*Addon
	state  map[string]*addonState
}

var (
	addonID    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,40}$`)
	settingKey = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,40}$`)
)

func newAddons(app *App) *Addons {
	a := &Addons{app: app, dir: filepath.Join(app.dir, "addons"), addons: map[string]*Addon{}, state: map[string]*addonState{}}
	os.MkdirAll(a.dir, 0o700)
	json.Unmarshal(app.loadSecret("addons"), &a.state)
	a.scan()
	return a
}

func (a *Addons) saveState() {
	plain, _ := json.Marshal(a.state)
	if err := a.app.saveSecret("addons", plain); err != nil {
		log.Println("could not save add-on settings:", err)
	}
}

func (a *Addons) stateOf(id string) *addonState {
	if a.state[id] == nil {
		a.state[id] = &addonState{Values: map[string]string{}}
	}
	if a.state[id].Values == nil {
		a.state[id].Values = map[string]string{}
	}
	return a.state[id]
}

// scan reads the add-ons folder, picking up new, changed and removed add-ons.
func (a *Addons) scan() {
	entries, _ := os.ReadDir(a.dir)
	a.mu.Lock()
	defer a.mu.Unlock()
	seen := map[string]bool{}
	for _, e := range entries {
		id := e.Name()
		if !e.IsDir() || !addonID.MatchString(id) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(a.dir, id, "addon.json"))
		if err != nil {
			continue
		}
		seen[id] = true
		ad := a.addons[id]
		if ad == nil {
			ad = &Addon{ID: id}
			a.addons[id] = ad
		}
		var m Addon
		if err := json.Unmarshal(raw, &m); err != nil || m.Name == "" || len(m.Run) == 0 {
			ad.Name, ad.Run, ad.Error = id, nil, "addon.json needs a name and a run command"
			continue
		}
		if ad.Run == nil && strings.HasPrefix(ad.Error, "addon.json") {
			ad.Error = ""
		}
		ad.Name, ad.Version, ad.Run, ad.EveryMinutes, ad.Settings = m.Name, m.Version, m.Run, max(m.EveryMinutes, 1), nil
		ad.EverySeconds = 0
		if m.EverySeconds > 0 {
			ad.EverySeconds = max(m.EverySeconds, 5)
		}
		for _, s := range m.Settings {
			if settingKey.MatchString(s.Key) {
				ad.Settings = append(ad.Settings, AddonSetting{Key: s.Key, Label: s.Label, Secret: s.Secret, Link: s.Link, LinkText: s.LinkText})
			}
		}
		ad.Enabled = a.stateOf(id).Enabled
	}
	for id := range a.addons {
		if !seen[id] {
			delete(a.addons, id)
		}
	}
}

// run executes the add-on once and stores what it printed.
func (a *Addons) run(id, action string, inputs map[string]string) {
	a.mu.Lock()
	ad := a.addons[id]
	if ad == nil || ad.running || len(ad.Run) == 0 {
		a.mu.Unlock()
		return
	}
	ad.running = true
	dir := filepath.Join(a.dir, id)
	args := append([]string(nil), ad.Run...)
	env := append(os.Environ(), "WINSTON_ACTION="+action)
	for k, v := range inputs {
		if settingKey.MatchString(k) {
			env = append(env, "WINSTON_INPUT_"+k+"="+v)
		}
	}
	for _, s := range ad.Settings {
		env = append(env, "WINSTON_SETTING_"+s.Key+"="+a.stateOf(id).Values[s.Key])
	}
	a.mu.Unlock()

	result, err := runAddon(dir, args, env)

	a.mu.Lock()
	defer a.mu.Unlock()
	ad.running, ad.LastRun, ad.Error = false, time.Now().Unix(), ""
	if err != nil {
		ad.Error = err.Error()
		return
	}
	ad.Result = result
}

func runAddon(dir string, args, env []string) (*AddonResult, error) {
	// A program inside the add-on's own folder wins over one on the PATH.
	if local := filepath.Join(dir, args[0]); fileExists(local) {
		args[0] = local
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	cmd.Dir, cmd.Env = dir, env
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	hideWindow(cmd)
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, errors.New("took longer than 60 seconds and was stopped")
		}
		msg := strings.TrimSpace(errOut.String())
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return nil, fmt.Errorf("could not run: %v %s", err, msg)
	}
	var r AddonResult
	// Trim a byte-order mark, which some Windows tools put in front of their output.
	if err := json.Unmarshal(bytes.TrimPrefix(bytes.TrimSpace(out.Bytes()), []byte("\xef\xbb\xbf")), &r); err != nil {
		return nil, errors.New("did not print valid JSON")
	}
	if r.Headline == "" {
		return nil, errors.New(`printed JSON without a "headline"`)
	}
	if r.Level != "warn" && r.Level != "bad" {
		r.Level = "ok"
	}
	return &r, nil
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

// loop rescans the folder and runs whatever is due.
func (a *Addons) loop() {
	for {
		a.scan()
		a.mu.Lock()
		var due []string
		for id, ad := range a.addons {
			gap := int64(ad.EveryMinutes) * 60
			if ad.EverySeconds > 0 {
				gap = int64(ad.EverySeconds)
			}
			if ad.Enabled && time.Now().Unix()-ad.LastRun >= gap {
				due = append(due, id)
			}
		}
		a.mu.Unlock()
		for _, id := range due {
			go a.run(id, "", nil)
		}
		time.Sleep(5 * time.Second)
	}
}

// list returns every add-on, sorted by name, with settings filled in for display.
func (a *Addons) list() []Addon {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := []Addon{}
	for id, ad := range a.addons {
		c := *ad
		c.Settings = nil
		for _, s := range ad.Settings {
			v := a.stateOf(id).Values[s.Key]
			s.Set = v != ""
			if !s.Secret {
				s.Value = v
			}
			c.Settings = append(c.Settings, s)
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Summaries gives the home page a card for each enabled add-on.
func (a *Addons) Summaries() []Summary {
	var out []Summary
	for _, ad := range a.list() {
		if !ad.Enabled {
			continue
		}
		s := Summary{ID: "addon-" + ad.ID, Title: ad.Name, Path: "/addons/" + ad.ID, Headline: "Starting", Detail: "Waiting for the first result", Level: "ok"}
		if ad.Error != "" {
			s.Headline, s.Detail, s.Level = "Add-on problem", "It "+ad.Error, "warn"
		} else if ad.Result != nil {
			s.Headline, s.Detail, s.Level = ad.Result.Headline, ad.Result.Detail, ad.Result.Level
		}
		out = append(out, s)
	}
	return out
}

func (a *Addons) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/addons", func(w http.ResponseWriter, r *http.Request) {
		a.scan()
		reply(w, 200, map[string]any{"dir": a.dir, "addons": a.list()})
	})

	// change wraps a handler that needs an existing add-on and a JSON body.
	change := func(fn func(id string, in map[string]any)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			id := r.PathValue("id")
			a.mu.Lock()
			_, ok := a.addons[id]
			a.mu.Unlock()
			if !ok {
				fail(w, 404, errors.New("add-on not found"))
				return
			}
			var in map[string]any
			json.NewDecoder(r.Body).Decode(&in)
			fn(id, in)
			reply(w, 200, map[string]bool{"ok": true})
		}
	}

	mux.HandleFunc("POST /api/addons/{id}/enable", change(func(id string, in map[string]any) {
		on, _ := in["enabled"].(bool)
		a.mu.Lock()
		a.stateOf(id).Enabled, a.addons[id].Enabled = on, on
		a.saveState()
		a.mu.Unlock()
		if on {
			a.run(id, "", nil)
		}
	}))

	// Removes the add-on's folder, with anything it saved there. Its settings are kept
	// in case it is installed again.
	mux.HandleFunc("POST /api/addons/{id}/remove", change(func(id string, in map[string]any) {
		a.mu.Lock()
		a.stateOf(id).Enabled = false
		a.saveState()
		a.mu.Unlock()
		if err := os.RemoveAll(filepath.Join(a.dir, id)); err != nil {
			log.Println("could not remove add-on:", err)
		}
		a.scan()
	}))

	mux.HandleFunc("POST /api/addons/{id}/settings", change(func(id string, in map[string]any) {
		values, _ := in["values"].(map[string]any)
		a.mu.Lock()
		for _, s := range a.addons[id].Settings {
			v, _ := values[s.Key].(string)
			if v == "" && s.Secret { // a blank secret means "keep what you have"
				continue
			}
			a.stateOf(id).Values[s.Key] = v
		}
		a.saveState()
		on := a.addons[id].Enabled
		a.mu.Unlock()
		if on {
			a.run(id, "", nil)
		}
	}))

	// Runs the add-on now; with an action id, that is passed to it as WINSTON_ACTION,
	// and anything typed into its page as WINSTON_INPUT_<KEY>.
	mux.HandleFunc("POST /api/addons/{id}/run", change(func(id string, in map[string]any) {
		action, _ := in["action"].(string)
		a.mu.Lock()
		on := a.addons[id].Enabled
		a.mu.Unlock()
		if on {
			inputs := map[string]string{}
			if m, ok := in["inputs"].(map[string]any); ok {
				for k, v := range m {
					inputs[k], _ = v.(string)
				}
			}
			a.run(id, action, inputs)
		}
	}))
}
