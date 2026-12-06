package main

// Websites module: checks a list of URLs and keeps their up/down history.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Websites struct {
	app *App
}

type Site struct {
	ID      int64   `json:"id"`
	Name    string  `json:"name"`
	URL     string  `json:"url"`
	Checked int64   `json:"checked"` // unix seconds of the last check, 0 if never
	Up      bool    `json:"up"`
	Code    int     `json:"code"`
	Ms      int     `json:"ms"`
	Error   string  `json:"error"`
	Uptime  float64 `json:"uptime"` // percent over the last 24 hours
	AvgMs   int     `json:"avg_ms"`
	Strip   []int   `json:"strip"` // 48 half-hours, oldest first: 1 up, 0 had a failure, -1 no data
	Times   []int   `json:"times"` // recent response times in ms, oldest first
}

func newWebsites(app *App) *Websites {
	_, err := app.db.Exec(`
		CREATE TABLE IF NOT EXISTS sites (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, url TEXT);
		CREATE TABLE IF NOT EXISTS site_checks (site_id INTEGER, ts INTEGER, up INTEGER, code INTEGER, ms INTEGER, err TEXT,
			PRIMARY KEY (site_id, ts)) WITHOUT ROWID;`)
	if err != nil {
		log.Fatal(err)
	}
	app.db.Exec(`DELETE FROM site_checks WHERE ts < ?`, time.Now().AddDate(0, 0, -90).Unix())
	w := &Websites{app}
	if app.demo && len(w.sites()) == 0 {
		w.seedDemo()
	}
	return w
}

func (w *Websites) ID() string           { return "websites" }
func (w *Websites) Every() time.Duration { return time.Minute }

type check struct {
	up   bool
	code int
	ms   int
	err  string
}

var siteClient = &http.Client{Timeout: 10 * time.Second}

// checkSite fetches the URL once. Up means it answered with a status below 400.
func checkSite(u string) check {
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return check{err: "not a valid address"}
	}
	req.Header.Set("User-Agent", "Winston-status-check")
	start := time.Now()
	resp, err := siteClient.Do(req)
	ms := int(time.Since(start).Milliseconds())
	if err != nil {
		msg := "could not connect"
		var ue *url.Error
		if errors.As(err, &ue) && ue.Timeout() {
			msg = "timed out after 10 seconds"
		}
		return check{ms: ms, err: msg}
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	c := check{up: resp.StatusCode < 400, code: resp.StatusCode, ms: ms}
	if !c.up {
		c.err = "answered with HTTP " + strconv.Itoa(resp.StatusCode)
	}
	return c
}

func (w *Websites) sites() []Site {
	rows, err := w.app.db.Query(`SELECT id, name, url FROM sites ORDER BY name`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []Site
	for rows.Next() {
		var s Site
		rows.Scan(&s.ID, &s.Name, &s.URL)
		out = append(out, s)
	}
	return out
}

func (w *Websites) record(id int64, t time.Time, c check) {
	w.app.db.Exec(`INSERT OR REPLACE INTO site_checks VALUES (?,?,?,?,?,?)`, id, t.Unix(), c.up, c.code, c.ms, c.err)
}

// Poll checks every site at the same time.
func (w *Websites) Poll() {
	sites := w.sites()
	results := make([]check, len(sites))
	var wg sync.WaitGroup
	for i, s := range sites {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if w.app.demo {
				results[i] = demoCheck(s.Name)
			} else {
				results[i] = checkSite(s.URL)
			}
		}()
	}
	wg.Wait()
	now := time.Now()
	for i, s := range sites {
		w.record(s.ID, now, results[i])
	}
}

// list returns every site with its latest check and last-24-hour figures.
func (w *Websites) list() []Site {
	sites := w.sites()
	now := time.Now().Unix()
	since := now - 24*3600
	for i := range sites {
		s := &sites[i]
		s.Strip = make([]int, 48)
		for j := range s.Strip {
			s.Strip[j] = -1
		}
		rows, err := w.app.db.Query(`SELECT ts, up, code, ms, err FROM site_checks WHERE site_id = ? AND ts > ? ORDER BY ts`, s.ID, since)
		if err != nil {
			continue
		}
		var n, ups, sum int
		for rows.Next() {
			var ts int64
			rows.Scan(&ts, &s.Up, &s.Code, &s.Ms, &s.Error) // the last row scanned is the latest check
			s.Checked = ts
			n++
			slot := min(int((ts-since)/1800), 47)
			if s.Up {
				ups++
				sum += s.Ms
				if s.Strip[slot] == -1 {
					s.Strip[slot] = 1
				}
			} else {
				s.Strip[slot] = 0
			}
			s.Times = append(s.Times, s.Ms)
		}
		rows.Close()
		if n > 0 {
			s.Uptime = float64(ups) * 100 / float64(n)
		}
		if ups > 0 {
			s.AvgMs = sum / ups
		}
		if len(s.Times) > 60 {
			s.Times = s.Times[len(s.Times)-60:]
		}
	}
	if sites == nil {
		sites = []Site{}
	}
	return sites
}

func (w *Websites) Summary() Summary {
	sites := w.list()
	if len(sites) == 0 {
		return Summary{Headline: "No sites yet", Detail: "Add a website to watch in Settings", Level: "off"}
	}
	var down []string
	for _, s := range sites {
		if s.Checked > 0 && !s.Up {
			down = append(down, s.Name)
		}
	}
	if len(down) > 0 {
		return Summary{Headline: fmt.Sprintf("%d of %d down", len(down), len(sites)), Detail: strings.Join(down, ", "), Level: "bad"}
	}
	n := len(sites)
	return Summary{Headline: fmt.Sprintf("%s %d %s up", plural(n, "", "All"), n, plural(n, "site", "sites")), Detail: "Checked every minute", Level: "ok"}
}

func (w *Websites) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/websites", func(rw http.ResponseWriter, r *http.Request) {
		reply(rw, 200, map[string]any{"sites": w.list()})
	})

	mux.HandleFunc("POST /api/websites", func(rw http.ResponseWriter, r *http.Request) {
		var in struct{ Name, URL string }
		json.NewDecoder(r.Body).Decode(&in)
		in.URL = strings.TrimSpace(in.URL)
		if !strings.Contains(in.URL, "://") {
			in.URL = "https://" + in.URL
		}
		u, err := url.Parse(in.URL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			fail(rw, 400, errors.New("Enter a web address such as https://example.com"))
			return
		}
		if in.Name = strings.TrimSpace(in.Name); in.Name == "" {
			in.Name = u.Host
		}
		if _, err := w.app.db.Exec(`INSERT INTO sites (name, url) VALUES (?, ?)`, in.Name, in.URL); err != nil {
			fail(rw, 500, err)
			return
		}
		w.Poll()
		reply(rw, 200, map[string]bool{"ok": true})
	})

	mux.HandleFunc("DELETE /api/websites/{id}", func(rw http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		w.app.db.Exec(`DELETE FROM sites WHERE id = ?`, id)
		w.app.db.Exec(`DELETE FROM site_checks WHERE site_id = ?`, id)
		reply(rw, 200, map[string]bool{"ok": true})
	})
}

// Demo mode: three pretend sites, one of which is having a bad day.
func demoCheck(name string) check {
	if name == "Client portal" && time.Now().Minute()%30 < 6 {
		return check{code: 503, ms: 40, err: "answered with HTTP 503"}
	}
	return check{up: true, code: 200, ms: 120 + rand.Intn(180)}
}

func (w *Websites) seedDemo() {
	w.app.db.Exec("PRAGMA synchronous=OFF")
	defer w.app.db.Exec("PRAGMA synchronous=FULL")
	now := time.Now()
	for _, s := range [][2]string{{"Blog", "https://blog.example.com"}, {"Client portal", "https://portal.example.com"}, {"Shop", "https://shop.example.com"}} {
		res, _ := w.app.db.Exec(`INSERT INTO sites (name, url) VALUES (?, ?)`, s[0], s[1])
		id, _ := res.LastInsertId()
		for t := now.Add(-24 * time.Hour); t.Before(now); t = t.Add(5 * time.Minute) {
			c := check{up: true, code: 200, ms: 120 + rand.Intn(180)}
			if ago := now.Sub(t); s[0] == "Client portal" && ago > 7*time.Hour && ago < 8*time.Hour {
				c = check{code: 503, ms: 40, err: "answered with HTTP 503"}
			}
			w.record(id, t, c)
		}
	}
}
