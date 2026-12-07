//go:build !windows

package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMarket(t *testing.T) {
	index := `{"addons":[
		{"id":"hello","name":"Hello","version":"1.1.0","files":["addon.json","run.sh"]},
		{"id":"sneaky","name":"Sneaky","version":"1.0.0","files":["addon.json","../../evil.txt"]},
		{"id":"Bad Id","name":"x","version":"1.0.0","files":["addon.json"]}]}`
	files := map[string]string{
		"/index.json":        index,
		"/hello/addon.json":  `{"name":"Hello","version":"1.1.0","run":["sh","run.sh"]}`,
		"/hello/run.sh":      `echo '{"headline":"new"}'`,
		"/sneaky/addon.json": `{"name":"Sneaky","run":["sh","x"]}`,
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if body, ok := files[r.URL.Path]; ok {
			w.Write([]byte(body))
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()
	old := marketBase
	marketBase = srv.URL + "/"
	defer func() { marketBase = old }()

	a := newAddons(&App{dir: t.TempDir()})
	m := &Market{addons: a}

	list, problem := m.list(false)
	if problem != "" || len(list) != 2 || list[0].Installed {
		t.Fatalf("want two add-ons on offer, none installed: %v %q", list, problem)
	}
	if err := m.install("sneaky"); err == nil {
		t.Fatal("a file path that climbs out of the folder should be refused")
	}
	if _, err := os.Stat(filepath.Join(a.dir, "sneaky")); err == nil {
		t.Fatal("a refused add-on should leave nothing behind")
	}
	if err := m.install("nope"); err == nil {
		t.Fatal("an add-on that is not in the market should be refused")
	}

	// An older copy with something it saved for itself: updating keeps that file.
	writeAddon(t, a, "hello", `{"name":"Hello","version":"1.0.0","run":["sh","run.sh"]}`, `echo old`)
	os.WriteFile(filepath.Join(a.dir, "hello", "key.txt"), []byte("secret"), 0o600)
	a.scan()
	if list, _ = m.list(false); !list[0].Installed || !list[0].Update {
		t.Fatalf("the older copy should be offered an update: %+v", list[0])
	}
	if err := m.install("hello"); err != nil {
		t.Fatal(err)
	}
	if list, _ = m.list(false); !list[0].Installed || list[0].Update {
		t.Fatalf("should be up to date after installing: %+v", list[0])
	}
	script, _ := os.ReadFile(filepath.Join(a.dir, "hello", "run.sh"))
	kept, _ := os.ReadFile(filepath.Join(a.dir, "hello", "key.txt"))
	if !strings.Contains(string(script), "new") || string(kept) != "secret" {
		t.Fatal("the script should be replaced and the saved file kept")
	}

	// When GitHub can't be reached, say so and keep showing the last list.
	srv.Close()
	if list, problem = m.list(true); problem == "" || len(list) != 2 {
		t.Fatalf("want the old list and a problem: %d %q", len(list), problem)
	}
}
