//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writeAddon(t *testing.T, a *Addons, id, manifest, script string) {
	t.Helper()
	dir := filepath.Join(a.dir, id)
	os.MkdirAll(dir, 0o700)
	os.WriteFile(filepath.Join(dir, "addon.json"), []byte(manifest), 0o600)
	os.WriteFile(filepath.Join(dir, "run.sh"), []byte(script), 0o700)
}

func TestAddons(t *testing.T) {
	a := newAddons(&App{dir: t.TempDir()})
	writeAddon(t, a, "hello", `{"name":"Hello","run":["sh","run.sh"],"settings":[{"key":"WHO","label":"Who"},{"key":"bad key","label":"x"}]}`,
		`echo "{\"headline\":\"Hi $WINSTON_SETTING_WHO\",\"detail\":\"action=$WINSTON_ACTION\",\"level\":\"warn\",\"blocks\":[{\"type\":\"text\",\"text\":\"x\"}]}"`)
	writeAddon(t, a, "broken", `{"name":"Broken","run":["sh","run.sh"]}`, `echo not json`)
	writeAddon(t, a, "Bad Name", `{"name":"x","run":["sh","run.sh"]}`, ``)
	a.scan()

	if len(a.list()) != 2 {
		t.Fatalf("want 2 add-ons, got %d", len(a.list()))
	}
	if len(a.Summaries()) != 0 {
		t.Fatal("add-ons must start disabled")
	}
	a.run("hello", "", nil) // disabled add-ons can still be run directly; the API guards this
	a.stateOf("hello").Values["WHO"] = "there"
	a.stateOf("hello").Enabled, a.stateOf("broken").Enabled = true, true
	a.scan()
	a.run("hello", "go", nil)
	a.run("broken", "", nil)

	got := map[string]Summary{}
	for _, s := range a.Summaries() {
		got[s.ID] = s
	}
	if h := got["addon-hello"]; h.Headline != "Hi there" || h.Detail != "action=go" || h.Level != "warn" || h.Path != "/addons/hello" {
		t.Errorf("hello wrong: %+v", h)
	}
	if b := got["addon-broken"]; b.Level != "warn" || b.Headline != "Add-on problem" {
		t.Errorf("broken wrong: %+v", b)
	}
	if s := a.list()[1].Settings; len(s) != 1 || s[0].Value != "there" {
		t.Errorf("settings wrong: %+v", s)
	}

	// Settings and the enabled switch survive a restart.
	a.saveState()
	b := newAddons(a.app)
	if !b.list()[1].Enabled || b.stateOf("hello").Values["WHO"] != "there" {
		t.Error("state was not kept")
	}
}
