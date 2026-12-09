// Winston hub: runs each module's checks and serves a local API for the dashboard.
// In the installed app it is also the launcher: it starts the dashboard,
// opens the window and sits in the system tray.
package main

import (
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const dashboardURL = "http://localhost:7373"

func main() {
	addr := flag.String("addr", "127.0.0.1:7374", "address for the local API")
	demo := flag.Bool("demo", false, "use pretend data instead of real accounts")
	background := flag.Bool("background", false, "start without opening the window")
	flag.Parse()

	// Only one Winston at a time: if it is already running, just show its window.
	listener, err := net.Listen("tcp", *addr)
	if err != nil {
		openWindow(dashboardURL)
		return
	}

	cfg, err := os.UserConfigDir()
	if err != nil {
		log.Fatal(err)
	}
	app := &App{dir: filepath.Join(cfg, "Winston"), demo: *demo}
	os.MkdirAll(app.dir, 0o700)

	file := "winston.db"
	if *demo {
		file = "demo.db"
	}
	if app.db, err = sql.Open("sqlite", filepath.Join(app.dir, file)); err != nil {
		log.Fatal(err)
	}
	app.db.SetMaxOpenConns(1)

	// Every built-in module Winston runs. Add new ones here.
	modules := []Module{
		newHeating(app),
		newWebsites(app),
		newGitHub(app),
	}
	addons := newAddons(app)

	mux := http.NewServeMux()
	updater := &Updater{app: app, quit: quitApp}
	updater.Routes(mux)

	// The order of the menu tabs and home cards, as a list of summary ids.
	var menuMu sync.Mutex
	var menu []string
	json.Unmarshal(app.loadSecret("menu-order"), &menu)
	// Tabs the user has chosen not to show.
	hidden := []string{}
	json.Unmarshal(app.loadSecret("menu-hidden"), &hidden)
	// Everything the dashboard needs to draw its frame, in one call: the add-ons,
	// the menu order and whether this is demo mode.
	mux.HandleFunc("GET /api/shell", func(w http.ResponseWriter, r *http.Request) {
		addons.scan()
		menuMu.Lock()
		order := append([]string{}, menu...)
		hide := append([]string{}, hidden...)
		menuMu.Unlock()
		updater.mu.Lock()
		update := updater.status()
		updater.mu.Unlock()
		reply(w, 200, map[string]any{"dir": addons.dir, "addons": addons.list(), "order": order, "hidden": hide, "demo": app.demo, "update": update})
	})

	mux.HandleFunc("POST /api/menu", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Order []string }
		json.NewDecoder(r.Body).Decode(&in)
		data, _ := json.Marshal(in.Order)
		if err := app.saveSecret("menu-order", data); err != nil {
			fail(w, 500, err)
			return
		}
		menuMu.Lock()
		menu = in.Order
		menuMu.Unlock()
		reply(w, 200, map[string]bool{"ok": true})
	})
	// Hides a tab, or shows it again.
	mux.HandleFunc("POST /api/menu/hidden", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			ID     string
			Hidden bool
		}
		json.NewDecoder(r.Body).Decode(&in)
		menuMu.Lock()
		defer menuMu.Unlock()
		kept := []string{}
		for _, id := range hidden {
			if id != in.ID {
				kept = append(kept, id)
			}
		}
		if in.Hidden && in.ID != "" {
			kept = append(kept, in.ID)
		}
		data, _ := json.Marshal(kept)
		if err := app.saveSecret("menu-hidden", data); err != nil {
			fail(w, 500, err)
			return
		}
		hidden = kept
		reply(w, 200, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /api/summary", func(w http.ResponseWriter, r *http.Request) {
		out := []Summary{}
		for _, m := range modules {
			s := m.Summary()
			s.ID = m.ID()
			out = append(out, s)
		}
		out = append(out, addons.Summaries()...)
		// Put them in the order the user chose; anything new goes at the end.
		menuMu.Lock()
		place := map[string]int{}
		for i, id := range menu {
			place[id] = i + 1
		}
		menuMu.Unlock()
		sort.SliceStable(out, func(i, j int) bool {
			a, b := place[out[i].ID], place[out[j].ID]
			return a != 0 && (b == 0 || a < b)
		})
		reply(w, 200, map[string]any{"demo": app.demo, "modules": out})
	})
	for _, m := range modules {
		m.Routes(mux)
		go func() {
			for {
				m.Poll()
				time.Sleep(m.Every())
			}
		}()
	}
	addons.Routes(mux)
	newMarket(addons).Routes(mux)
	go addons.loop()
	token, err := newToken(app.dir)
	if err != nil {
		log.Fatal(err)
	}
	host, _, _ := net.SplitHostPort(*addr)
	go func() { log.Fatal(http.Serve(listener, guard(mux, token, host))) }()
	fmt.Printf("Winston hub listening on http://%s (data in %s)\n", *addr, app.dir)

	// Installed app: the dashboard and its Ruby sit next to this program.
	dashboard := startDashboard()
	updater.mu.Lock()
	updater.installed = dashboard != nil
	updater.mu.Unlock()
	if !app.demo {
		go updater.loop()
	}
	if dashboard != nil && !*background {
		go func() {
			waitFor("127.0.0.1:7373", 20*time.Second)
			openWindow(dashboardURL)
		}()
	}
	runTray(dashboard != nil, func() { openWindow(dashboardURL) }, func() { openFolder(addons.dir) }, func() {
		updater.check()
		openWindow(dashboardURL + "/settings#updates")
	})
	if dashboard != nil {
		dashboard.Process.Kill()
	}
}

// startDashboard launches the bundled dashboard, or returns nil when running
// from source (where you start the dashboard yourself).
func startDashboard() *exec.Cmd {
	exe, err := os.Executable()
	if err != nil {
		return nil
	}
	dir := filepath.Dir(exe)
	ruby, script := filepath.Join(dir, "ruby", "bin", "rubyw.exe"), filepath.Join(dir, "dashboard", "app.rb")
	if !fileExists(ruby) || !fileExists(script) {
		return nil
	}
	cmd := exec.Command(ruby, script)
	cmd.Dir = filepath.Dir(script)
	cmd.Env = append(os.Environ(), "APP_ENV=production")
	hideWindow(cmd)
	if logFile, err := os.Create(filepath.Join(os.TempDir(), "winston-dashboard.log")); err == nil {
		cmd.Stdout, cmd.Stderr = logFile, logFile
	}
	if err := cmd.Start(); err != nil {
		log.Println("could not start the dashboard:", err)
		return nil
	}
	return cmd
}

func waitFor(addr string, limit time.Duration) {
	for end := time.Now().Add(limit); time.Now().Before(end); time.Sleep(300 * time.Millisecond) {
		if c, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
			c.Close()
			return
		}
	}
}
