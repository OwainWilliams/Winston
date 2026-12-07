package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// The list in the repository must match the add-on folders next to it.
func TestMarketIndexMatchesFolders(t *testing.T) {
	root := filepath.Join("..", "addons")
	raw, err := os.ReadFile(filepath.Join(root, "index.json"))
	if err != nil {
		t.Fatal(err)
	}
	var index struct{ Addons []MarketAddon }
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatal(err)
	}
	listed := map[string]MarketAddon{}
	for _, a := range index.Addons {
		listed[a.ID] = a
	}
	folders, _ := os.ReadDir(root)
	count := 0
	for _, f := range folders {
		if !f.IsDir() {
			continue
		}
		count++
		id := f.Name()
		entry, ok := listed[id]
		if !ok {
			t.Errorf("addons/%s is missing from addons/index.json", id)
			continue
		}
		var manifest Addon
		raw, _ := os.ReadFile(filepath.Join(root, id, "addon.json"))
		json.Unmarshal(raw, &manifest)
		if manifest.Name != entry.Name || manifest.Version != entry.Version || entry.Version == "" || entry.Description == "" {
			t.Errorf("%s: name and version in index.json must match addon.json, and it needs a description", id)
		}
		var have []string
		filepath.WalkDir(filepath.Join(root, id), func(p string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				rel, _ := filepath.Rel(filepath.Join(root, id), p)
				have = append(have, filepath.ToSlash(rel))
			}
			return nil
		})
		want := append([]string(nil), entry.Files...)
		sort.Strings(have)
		sort.Strings(want)
		if strings.Join(have, ",") != strings.Join(want, ",") {
			t.Errorf("%s: index.json lists %v but the folder has %v", id, want, have)
		}
	}
	if count != len(index.Addons) {
		t.Errorf("index.json lists %d add-ons but there are %d folders", len(index.Addons), count)
	}
}
