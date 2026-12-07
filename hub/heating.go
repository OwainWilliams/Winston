package main

// Heating module: Hive thermostat and radiator valves.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"
)

type Heating struct {
	app      *App
	store    *Store
	mu       sync.Mutex
	source   Source
	devices  []Device
	lastPoll time.Time
	lastErr  string
	pending  *pendingLogin
	polling  bool        // a check is running, so another need not start
	recheck  *time.Timer // the one check waiting to confirm recent changes
	lostWhy  string      // why Hive ended the last sign-in, shown in Settings until you sign in again
}

func newHeating(app *App) *Heating {
	store, err := newStore(app.db)
	if err != nil {
		log.Fatal(err)
	}
	h := &Heating{app: app, store: store}
	if app.demo {
		d := newDemo()
		h.source = d
		if store.Empty() {
			seedDemo(store, d.devices)
		}
	} else if s := h.loadSession(); s != nil {
		h.source = &hiveSource{s: s, save: h.saveSession}
	}
	return h
}

func (h *Heating) ID() string { return "heating" }

// Hive is slow to answer, and rooms change slowly. A change made here is read back straight away.
func (h *Heating) Every() time.Duration { return 3 * time.Minute }

func (h *Heating) saveSession(s *Session) {
	plain, _ := json.Marshal(s)
	if err := h.app.saveSecret("hive-session", plain); err != nil {
		log.Println("could not save Hive sign-in:", err)
	}
}

func (h *Heating) loadSession() *Session {
	var s Session
	if json.Unmarshal(h.app.loadSecret("hive-session"), &s) != nil || s.RefreshToken == "" {
		return nil
	}
	return &s
}

func (h *Heating) connect(s *Session) {
	h.saveSession(s)
	h.mu.Lock()
	h.source, h.pending, h.lastErr, h.lostWhy = &hiveSource{s: s, save: h.saveSession}, nil, "", ""
	h.mu.Unlock()
	h.Poll()
}

func (h *Heating) disconnect() {
	h.app.deleteSecret("hive-session")
	h.mu.Lock()
	h.source, h.devices, h.pending = nil, nil, nil
	h.mu.Unlock()
}

// Poll reads every device once and records the readings.
func (h *Heating) Poll() {
	h.mu.Lock()
	src := h.source
	if src == nil || h.polling {
		h.mu.Unlock()
		return
	}
	h.polling = true
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		h.polling = false
		h.mu.Unlock()
	}()
	devices, err := src.Devices()
	now := time.Now()
	if errors.Is(err, errSignedOut) {
		h.disconnect()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if errors.Is(err, errSignedOut) {
		h.lostWhy = err.Error()
	}
	if err != nil {
		h.lastErr = err.Error()
		log.Println("heating check failed:", err)
		return
	}
	h.devices, h.lastPoll, h.lastErr = devices, now, ""
	if err := h.store.Add(now, devices); err != nil {
		log.Println("could not save readings:", err)
	}
}

func (h *Heating) Summary() Summary {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.source == nil && h.lostWhy != "" {
		return Summary{Headline: "Signed out by Hive", Detail: "Sign in again in Settings", Level: "warn"}
	}
	if h.source == nil {
		return Summary{Headline: "Not connected", Detail: "Connect your Hive account in Settings", Level: "off"}
	}
	if h.lastErr != "" {
		return Summary{Headline: "Can't reach Hive", Detail: h.lastErr, Level: "warn"}
	}
	var rads, on, low int
	head := ""
	for _, d := range h.devices {
		if d.Kind == "thermostat" && head == "" {
			head = fmt.Sprintf("%.1f° indoors", d.Temp)
		}
		if d.Kind == "radiator" {
			rads++
			if d.Heating {
				on++
			}
		}
		if d.Battery >= 0 && d.Battery < 20 {
			low++
		}
	}
	if head == "" {
		head = "Heating"
	}
	s := Summary{Headline: head, Detail: fmt.Sprintf("%d of %d radiators heating", on, rads), Level: "ok"}
	if low > 0 {
		s.Level = "warn"
		s.Detail += fmt.Sprintf(" · %d %s low", low, plural(low, "battery", "batteries"))
	}
	return s
}

func (h *Heating) find(id string) (Device, Source, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, d := range h.devices {
		if d.ID == id {
			return d, h.source, h.source != nil
		}
	}
	return Device{}, nil, false
}

// control wraps a handler that changes one device.
func (h *Heating) control(change func(d Device, in map[string]any) (map[string]string, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		d, src, ok := h.find(r.PathValue("id"))
		if !ok {
			fail(w, 404, errors.New("device not found"))
			return
		}
		var in map[string]any
		json.NewDecoder(r.Body).Decode(&in)
		values, err := change(d, in)
		if err != nil {
			fail(w, 400, err)
			return
		}
		if err := src.Set(d, values); err != nil {
			fail(w, 502, err)
			return
		}
		// Hive has accepted the change. Show it straight away, then confirm
		// with a fresh reading in the background, because Hive can be slow.
		h.mu.Lock()
		for i := range h.devices {
			if h.devices[i].ID == d.ID {
				applyChange(&h.devices[i], values)
			}
		}
		// Several changes in a row share one check, a few seconds after the
		// last. Asking Hive for everything after each one gets us turned away.
		if h.recheck != nil {
			h.recheck.Stop()
		}
		h.recheck = time.AfterFunc(4*time.Second, h.Poll)
		h.mu.Unlock()
		reply(w, 200, map[string]bool{"ok": true})
	}
}

// applyChange updates our copy of a device to match what was just sent to Hive.
func applyChange(d *Device, values map[string]string) {
	if m, ok := values["mode"]; ok {
		d.Mode, d.BoostMins = m, 0
	}
	if t, err := strconv.ParseFloat(values["target"], 64); err == nil {
		d.Target = t
	}
	if mins, err := strconv.Atoi(values["boost"]); err == nil {
		d.BoostMins = mins
	}
}

func temp(f float64) string { return strconv.FormatFloat(f, 'f', 1, 64) }

func (h *Heating) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/heating", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		devices := h.devices
		if devices == nil {
			devices = []Device{}
		}
		out := map[string]any{"connected": h.source != nil, "error": h.lastErr, "awaiting_code": h.pending != nil, "devices": devices, "lost": h.lostWhy}
		if !h.lastPoll.IsZero() {
			out["last_poll"] = h.lastPoll.Unix()
		}
		reply(w, 200, out)
	})

	mux.HandleFunc("GET /api/heating/devices/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		hours, _ := strconv.Atoi(r.URL.Query().Get("hours"))
		if hours <= 0 || hours > 24*31 {
			hours = 24
		}
		rs, err := h.store.History(r.PathValue("id"), time.Now().Add(-time.Duration(hours)*time.Hour))
		if err != nil {
			fail(w, 500, err)
			return
		}
		reply(w, 200, rs)
	})

	mux.HandleFunc("GET /api/heating/devices/{id}/week", func(w http.ResponseWriter, r *http.Request) {
		days, err := h.store.Week(r.PathValue("id"), time.Now())
		if err != nil {
			fail(w, 500, err)
			return
		}
		reply(w, 200, days)
	})

	mux.HandleFunc("POST /api/heating/devices/{id}/target", h.control(func(d Device, in map[string]any) (map[string]string, error) {
		t, ok := in["target"].(float64)
		if !ok || t < 5 || t > 32 {
			return nil, errors.New("target must be between 5 and 32 degrees")
		}
		t = math.Round(t*2) / 2
		if d.Mode == "OFF" { // a target means nothing while off, so switch to manual
			return map[string]string{"mode": "MANUAL", "target": temp(t)}, nil
		}
		return map[string]string{"target": temp(t)}, nil
	}))

	mux.HandleFunc("POST /api/heating/devices/{id}/mode", h.control(func(d Device, in map[string]any) (map[string]string, error) {
		m, _ := in["mode"].(string)
		if m != "SCHEDULE" && m != "MANUAL" && m != "OFF" {
			return nil, errors.New("mode must be SCHEDULE, MANUAL or OFF")
		}
		return map[string]string{"mode": m}, nil
	}))

	mux.HandleFunc("POST /api/heating/devices/{id}/boost", h.control(func(d Device, in map[string]any) (map[string]string, error) {
		mins, _ := in["minutes"].(float64)
		if mins < 5 || mins > 360 {
			return nil, errors.New("boost must be between 5 and 360 minutes")
		}
		return map[string]string{"mode": "BOOST", "boost": strconv.Itoa(int(mins)), "target": temp(math.Max(d.Target, 22))}, nil
	}))

	mux.HandleFunc("POST /api/heating/login", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Email, Password string }
		json.NewDecoder(r.Body).Decode(&in)
		s, pending, err := login(in.Email, in.Password)
		switch {
		case errors.Is(err, errNeedCode):
			h.mu.Lock()
			h.pending = pending
			h.mu.Unlock()
			reply(w, 200, map[string]string{"status": "code_needed"})
		case err != nil:
			fail(w, 400, err)
		default:
			h.connect(s)
			reply(w, 200, map[string]string{"status": "connected"})
		}
	})

	mux.HandleFunc("POST /api/heating/login/code", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Code string }
		json.NewDecoder(r.Body).Decode(&in)
		h.mu.Lock()
		pending := h.pending
		h.pending = nil
		h.mu.Unlock()
		if pending == nil {
			fail(w, 400, errors.New("Sign in with your email and password first."))
			return
		}
		s, err := pending.confirm(in.Code)
		if err != nil {
			fail(w, 400, err)
			return
		}
		h.connect(s)
		reply(w, 200, map[string]string{"status": "connected"})
	})

	mux.HandleFunc("POST /api/heating/logout", func(w http.ResponseWriter, r *http.Request) {
		h.disconnect()
		reply(w, 200, map[string]bool{"ok": true})
	})
}
