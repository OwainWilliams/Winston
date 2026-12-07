package main

// Spotify module: what is playing now, with play/pause/skip controls.
// Signs in with Spotify's PKCE flow, so no client secret is ever needed.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	spotifyAuthURL  = "https://accounts.spotify.com/authorize"
	spotifyTokenURL = "https://accounts.spotify.com/api/token"
	spotifyAPI      = "https://api.spotify.com/v1"
	spotifyScopes   = "user-read-playback-state user-modify-playback-state"
)

// Now is what the dashboard draws on the record player.
type Now struct {
	Playing  bool     `json:"playing"`
	Active   bool     `json:"active"` // a track is loaded on some device
	Title    string   `json:"title"`
	Artists  string   `json:"artists"`
	Album    string   `json:"album"`
	Art      string   `json:"art"`
	URL      string   `json:"url"`
	Progress int      `json:"progress_ms"`
	Duration int      `json:"duration_ms"`
	Device   string   `json:"device"`
	Fetched  int64    `json:"fetched_ms"` // unix ms when Progress was true
	Shuffle  bool     `json:"shuffle"`
}

type Spotify struct {
	app      *App
	mu       sync.Mutex
	clientID string
	refresh  string
	access   string
	expires  time.Time
	now      Now
	lastErr  string
	// sign-in in progress
	verifier, state, redirect string
}

func newSpotify(app *App) *Spotify {
	s := &Spotify{app: app, clientID: string(app.loadSecret("spotify-client")), refresh: string(app.loadSecret("spotify-refresh"))}
	if app.demo {
		s.clientID, s.refresh = "demo", "demo"
	}
	return s
}

func (s *Spotify) ID() string           { return "spotify" }
func (s *Spotify) Every() time.Duration { return 4 * time.Second }

func randomString(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// tokenRequest posts to Spotify's token endpoint and returns the decoded reply.
func tokenRequest(form url.Values) (access, refresh string, expiresIn int, err error) {
	resp, err := httpClient.PostForm(spotifyTokenURL, form)
	if err != nil {
		return "", "", 0, errors.New("could not reach Spotify")
	}
	defer resp.Body.Close()
	var out struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int    `json:"expires_in"`
		Error        string `json:"error"`
		Description  string `json:"error_description"`
	}
	json.NewDecoder(resp.Body).Decode(&out)
	if out.AccessToken == "" {
		msg := out.Description
		if msg == "" {
			msg = fmt.Sprintf("Spotify refused the request (HTTP %d)", resp.StatusCode)
		}
		return "", "", 0, errors.New(msg)
	}
	return out.AccessToken, out.RefreshToken, out.ExpiresIn, nil
}

// token returns a valid access token, refreshing it when it is about to expire.
func (s *Spotify) token() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.access != "" && time.Now().Before(s.expires.Add(-30*time.Second)) {
		return s.access, nil
	}
	if s.refresh == "" {
		return "", errors.New("not connected")
	}
	access, refresh, exp, err := tokenRequest(url.Values{
		"grant_type": {"refresh_token"}, "refresh_token": {s.refresh}, "client_id": {s.clientID}})
	if err != nil {
		return "", err
	}
	s.access, s.expires = access, time.Now().Add(time.Duration(exp)*time.Second)
	if refresh != "" && refresh != s.refresh { // Spotify sometimes rotates it
		s.refresh = refresh
		s.app.saveSecret("spotify-refresh", []byte(refresh))
	}
	return s.access, nil
}

// call talks to the Spotify Web API. A 204 gives a nil body.
func (s *Spotify) call(method, path string) ([]byte, int, error) {
	tok, err := s.token()
	if err != nil {
		return nil, 0, err
	}
	req, _ := http.NewRequest(method, spotifyAPI+path, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, 0, errors.New("could not reach Spotify")
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return body, resp.StatusCode, nil
}

func (s *Spotify) fetchNow() (Now, error) {
	body, code, err := s.call("GET", "/me/player")
	if err != nil {
		return Now{}, err
	}
	switch {
	case code == 204 || len(body) == 0:
		return Now{}, nil
	case code == 429:
		return Now{}, errors.New("Spotify asked Winston to slow down")
	case code != 200:
		return Now{}, fmt.Errorf("Spotify returned HTTP %d", code)
	}
	var p struct {
		IsPlaying    bool `json:"is_playing"`
		ProgressMs   int  `json:"progress_ms"`
		ShuffleState bool `json:"shuffle_state"`
		Device       struct{ Name string }
		Item         *struct {
			Name         string
			DurationMs   int `json:"duration_ms"`
			ExternalURLs struct {
				Spotify string
			} `json:"external_urls"`
			Artists []struct{ Name string }
			Album   struct {
				Name   string
				Images []struct {
					URL   string
					Width int
				}
			}
		}
	}
	if err := json.Unmarshal(body, &p); err != nil || p.Item == nil {
		return Now{}, nil // an advert or podcast we cannot describe
	}
	n := Now{Active: true, Playing: p.IsPlaying, Title: p.Item.Name, Album: p.Item.Album.Name, URL: p.Item.ExternalURLs.Spotify,
		Progress: p.ProgressMs, Duration: p.Item.DurationMs, Device: p.Device.Name, Shuffle: p.ShuffleState, Fetched: time.Now().UnixMilli()}
	names := []string{}
	for _, a := range p.Item.Artists {
		names = append(names, a.Name)
	}
	n.Artists = strings.Join(names, ", ")
	if imgs := p.Item.Album.Images; len(imgs) > 0 {
		n.Art = imgs[0].URL // largest first
	}
	return n, nil
}

func (s *Spotify) Poll() {
	s.mu.Lock()
	connected := s.refresh != ""
	s.mu.Unlock()
	if !connected {
		return
	}
	if s.app.demo {
		s.mu.Lock()
		s.now = demoNow()
		s.mu.Unlock()
		return
	}
	n, err := s.fetchNow()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil {
		s.lastErr = err.Error()
		log.Println("Spotify check:", err)
		return
	}
	s.lastErr, s.now = "", n
}

func (s *Spotify) Summary() Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.refresh == "":
		return Summary{Headline: "Not connected", Detail: "Connect Spotify in Settings", Level: "off"}
	case s.lastErr != "" && !s.now.Active:
		return Summary{Headline: "Can't reach Spotify", Detail: s.lastErr, Level: "warn"}
	case !s.now.Active:
		return Summary{Headline: "Nothing playing", Detail: "Start music on any device", Level: "ok"}
	}
	head := s.now.Title
	if !s.now.Playing {
		head += " (paused)"
	}
	return Summary{Headline: head, Detail: s.now.Artists, Level: "ok"}
}

func (s *Spotify) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/spotify", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		reply(w, 200, map[string]any{"connected": s.refresh != "", "now": s.now, "error": s.lastErr})
	})

	// Step 1: the dashboard gives us its Client ID and redirect address; we hand back the Spotify sign-in link.
	mux.HandleFunc("POST /api/spotify/auth", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ ClientID, Redirect string }
		json.NewDecoder(r.Body).Decode(&in)
		in.ClientID = strings.TrimSpace(in.ClientID)
		if in.ClientID == "" {
			fail(w, 400, errors.New("Enter your Spotify Client ID."))
			return
		}
		verifier := randomString(64)
		sum := sha256.Sum256([]byte(verifier))
		s.mu.Lock()
		s.verifier, s.state, s.redirect, s.clientID = verifier, randomString(16), in.Redirect, in.ClientID
		state := s.state
		s.mu.Unlock()
		q := url.Values{"client_id": {in.ClientID}, "response_type": {"code"}, "redirect_uri": {in.Redirect},
			"scope": {spotifyScopes}, "state": {state}, "code_challenge_method": {"S256"},
			"code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}}
		reply(w, 200, map[string]string{"url": spotifyAuthURL + "?" + q.Encode()})
	})

	// Step 2: Spotify sends the browser back with a code, which we swap for tokens.
	mux.HandleFunc("POST /api/spotify/callback", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Code, State string }
		json.NewDecoder(r.Body).Decode(&in)
		s.mu.Lock()
		verifier, state, redirect, client := s.verifier, s.state, s.redirect, s.clientID
		s.verifier, s.state = "", "" // one use only
		s.mu.Unlock()
		if verifier == "" || in.State != state || in.Code == "" {
			fail(w, 400, errors.New("That sign-in link has expired. Start again from Settings."))
			return
		}
		access, refresh, exp, err := tokenRequest(url.Values{"grant_type": {"authorization_code"}, "code": {in.Code},
			"redirect_uri": {redirect}, "client_id": {client}, "code_verifier": {verifier}})
		if err != nil {
			fail(w, 400, err)
			return
		}
		if err := s.app.saveSecret("spotify-client", []byte(client)); err != nil {
			fail(w, 500, err)
			return
		}
		if err := s.app.saveSecret("spotify-refresh", []byte(refresh)); err != nil {
			fail(w, 500, err)
			return
		}
		s.mu.Lock()
		s.refresh, s.access, s.expires, s.lastErr = refresh, access, time.Now().Add(time.Duration(exp)*time.Second), ""
		s.mu.Unlock()
		go s.Poll()
		reply(w, 200, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /api/spotify/control/{action}", func(w http.ResponseWriter, r *http.Request) {
		action := r.PathValue("action")
		if s.app.demo {
			s.mu.Lock()
			demoControl(action)
			s.now = demoNow()
			s.mu.Unlock()
			reply(w, 200, map[string]bool{"ok": true})
			return
		}
		method, path := "PUT", ""
		switch action {
		case "play":
			path = "/me/player/play"
		case "pause":
			path = "/me/player/pause"
		case "next":
			method, path = "POST", "/me/player/next"
		case "previous":
			method, path = "POST", "/me/player/previous"
		default:
			fail(w, 400, errors.New("unknown action"))
			return
		}
		body, code, err := s.call(method, path)
		switch {
		case err != nil:
			fail(w, 502, err)
		case code == 403:
			fail(w, 403, errors.New("Spotify only allows playback control on Premium accounts."))
		case code == 404:
			fail(w, 404, errors.New("No active Spotify device. Start music on one first."))
		case code >= 300:
			log.Println("Spotify control:", code, string(body))
			fail(w, 502, fmt.Errorf("Spotify returned HTTP %d", code))
		default:
			time.Sleep(400 * time.Millisecond) // let Spotify catch up before we read it back
			s.Poll()
			reply(w, 200, map[string]bool{"ok": true})
		}
	})

	mux.HandleFunc("POST /api/spotify/logout", func(w http.ResponseWriter, r *http.Request) {
		s.app.deleteSecret("spotify-refresh")
		s.app.deleteSecret("spotify-client")
		s.mu.Lock()
		s.clientID, s.refresh, s.access, s.now, s.lastErr = "", "", "", Now{}, ""
		s.mu.Unlock()
		reply(w, 200, map[string]bool{"ok": true})
	})
}

// ---- demo ----

var (
	demoBase   int // progress when last started or paused, in ms
	demoSince  = time.Now()
	demoPaused bool
	demoIndex  int
)

var demoTracks = []Now{
	{Title: "Midnight City", Artists: "M83", Album: "Hurry Up, We're Dreaming", Duration: 243000},
	{Title: "Dreams", Artists: "Fleetwood Mac", Album: "Rumours", Duration: 257000},
	{Title: "Teardrop", Artists: "Massive Attack", Album: "Mezzanine", Duration: 330000},
}

func demoProgress() int {
	p := demoBase
	if !demoPaused {
		p += int(time.Since(demoSince).Milliseconds())
	}
	return p
}

func demoControl(action string) {
	switch action {
	case "play":
		if demoPaused {
			demoPaused, demoSince = false, time.Now()
		}
	case "pause":
		if !demoPaused {
			demoBase, demoPaused = demoProgress(), true
		}
	case "next", "previous":
		step := 1
		if action == "previous" {
			step = len(demoTracks) - 1
		}
		demoIndex, demoBase, demoSince = (demoIndex+step)%len(demoTracks), 0, time.Now()
	}
}

func demoNow() Now {
	n := demoTracks[demoIndex]
	n.Active, n.Playing, n.Device, n.Fetched = true, !demoPaused, "This PC", time.Now().UnixMilli()
	n.Progress = demoProgress() % n.Duration
	n.URL = "https://open.spotify.com"
	return n
}
