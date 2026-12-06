package main

// What every module shares: the data folder, the database, encrypted secrets
// and small HTTP helpers.

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// Module is one area Winston looks after (heating, websites, GitHub...).
// To add one: implement this in a new file and list it in main.go.
type Module interface {
	ID() string                // short name, also the API prefix: /api/<id>/...
	Every() time.Duration      // how often Poll runs
	Poll()                     // fetch fresh data
	Routes(mux *http.ServeMux) // register this module's API
	Summary() Summary          // one card for the home page
}

// Summary is what the home page shows for a module.
type Summary struct {
	ID       string `json:"id"`
	Title    string `json:"title,omitempty"` // add-ons only; built-in modules are named by the dashboard
	Path     string `json:"path,omitempty"`  // add-ons only
	Headline string `json:"headline"`
	Detail   string `json:"detail"`
	Level    string `json:"level"` // "ok", "warn", "bad" or "off" (not set up)
}

type App struct {
	dir  string // where data and secrets live
	demo bool
	db   *sql.DB
}

// saveSecret stores a value encrypted on disk (Windows data protection).
func (a *App) saveSecret(name string, value []byte) error {
	secret, err := protect(value)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(a.dir, name+".bin"), secret, 0o600)
}

func (a *App) loadSecret(name string) []byte {
	secret, err := os.ReadFile(filepath.Join(a.dir, name+".bin"))
	if err != nil {
		return nil
	}
	plain, err := unprotect(secret)
	if err != nil {
		return nil
	}
	return plain
}

func (a *App) deleteSecret(name string) { os.Remove(filepath.Join(a.dir, name+".bin")) }

var httpClient = &http.Client{Timeout: 15 * time.Second}

func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, err error) {
	reply(w, code, map[string]string{"error": err.Error()})
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}
