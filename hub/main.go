// Winston hub: runs each module's checks and serves a local API for the dashboard.
package main

import (
	"database/sql"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:7374", "address for the local API")
	demo := flag.Bool("demo", false, "use pretend data instead of real accounts")
	flag.Parse()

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

	// Every module Winston runs. Add new ones here.
	modules := []Module{
		newHeating(app),
		newWebsites(app),
		newGitHub(app),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/summary", func(w http.ResponseWriter, r *http.Request) {
		out := []Summary{}
		for _, m := range modules {
			s := m.Summary()
			s.ID = m.ID()
			out = append(out, s)
		}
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

	fmt.Printf("Winston hub listening on http://%s (data in %s)\n", *addr, app.dir)
	log.Fatal(http.ListenAndServe(*addr, mux))
}
