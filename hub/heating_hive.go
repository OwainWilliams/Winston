package main

// Reading and controlling Hive heating devices through the API the Hive app uses.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const hiveBase = "https://beekeeper-uk.hivehome.com/1.0"

type Slot struct {
	Start  string  `json:"start"` // "06:30"
	End    string  `json:"end"`
	Target float64 `json:"target"`
	Now    bool    `json:"now"`
}

type Device struct {
	ID        string  `json:"id"`
	HiveType  string  `json:"hive_type"` // "heating" or "trvcontrol"
	Kind      string  `json:"kind"`      // "thermostat" or "radiator"
	Name      string  `json:"name"`
	Temp      float64 `json:"temp"`
	Target    float64 `json:"target"`
	Mode      string  `json:"mode"` // SCHEDULE, MANUAL, OFF or BOOST
	Heating   bool    `json:"heating"`
	BoostMins int     `json:"boost_mins"`
	Battery   int     `json:"battery"` // percent, -1 if unknown
	Signal    int     `json:"signal"`  // percent, -1 if unknown
	Online    bool    `json:"online"`
	Schedule  []Slot  `json:"schedule"` // today's slots
}

// Source is where devices come from: the real Hive account or the demo.
type Source interface {
	Devices() ([]Device, error)
	Set(d Device, values map[string]string) error
}

var errSignedOut = errors.New("Hive ended the saved sign-in, so you need to sign in again")

type hiveSource struct {
	s    *Session
	save func(*Session)
	mu   sync.Mutex // one caller at a time renews the token
}

// errBusy is Hive turning a request away because too many arrived together.
var errBusy = errors.New("Hive is turning requests away for a moment. Wait a few seconds and try again.")

func (h *hiveSource) token() (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if time.Until(h.s.Expires) < 5*time.Minute {
		if err := h.s.refresh(); err != nil {
			var refused *refusedError
			if errors.As(err, &refused) {
				log.Println("Hive ended the saved sign-in:", refused.detail)
				return "", fmt.Errorf("%w (Hive said: %s)", errSignedOut, refused.detail)
			}
			return "", err
		}
		h.save(h.s)
	}
	return h.s.IDToken, nil
}

// Hive's full device list can take well over 15 seconds to arrive.
var hiveClient = &http.Client{Timeout: 45 * time.Second}

func (h *hiveSource) call(method, path string, body []byte) (*http.Response, error) {
	tok, err := h.token()
	if err != nil {
		return nil, err
	}
	req, _ := http.NewRequest(method, hiveBase+path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "*/*")
	req.Header.Set("Authorization", tok)
	resp, err := hiveClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == 401 {
		resp.Body.Close()
		h.mu.Lock()
		h.s.Expires = time.Time{} // force a refresh next time
		h.mu.Unlock()
		return nil, errors.New("Hive rejected the token, will retry")
	}
	if resp.StatusCode == 403 || resp.StatusCode == 429 {
		resp.Body.Close()
		return nil, fmt.Errorf("%w (HTTP %d)", errBusy, resp.StatusCode)
	}
	if resp.StatusCode != 200 {
		resp.Body.Close()
		return nil, fmt.Errorf("Hive replied with HTTP %d", resp.StatusCode)
	}
	return resp, nil
}

func (h *hiveSource) Devices() ([]Device, error) {
	resp, err := h.call("GET", "/nodes/all?products=true&devices=true", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var all struct {
		Products []map[string]any `json:"products"`
		Devices  []map[string]any `json:"devices"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&all); err != nil {
		return nil, err
	}
	return parseHive(all.Products, all.Devices, time.Now()), nil
}

func (h *hiveSource) Set(d Device, values map[string]string) error {
	body, _ := json.Marshal(values)
	resp, err := h.call("POST", "/nodes/"+d.HiveType+"/"+d.ID, body)
	if errors.Is(err, errBusy) { // give Hive a moment, then try once more
		time.Sleep(3 * time.Second)
		resp, err = h.call("POST", "/nodes/"+d.HiveType+"/"+d.ID, body)
	}
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func num(m map[string]any, k string, def float64) float64 {
	if f, ok := m[k].(float64); ok {
		return f
	}
	return def
}

// parseHive turns Hive's products (things you control) and devices (the
// hardware, with battery and signal) into our Device list.
func parseHive(products, devices []map[string]any, now time.Time) []Device {
	hw := map[string]map[string]any{}
	for _, d := range devices {
		hw[str(d, "id")] = d
	}
	var out []Device
	for _, p := range products {
		typ := str(p, "type")
		if typ != "heating" && typ != "trvcontrol" {
			continue
		}
		props, state := obj(p, "props"), obj(p, "state")
		d := Device{
			ID: str(p, "id"), HiveType: typ, Kind: "radiator", Name: str(state, "name"),
			Temp: num(props, "temperature", 0), Target: num(state, "target", num(state, "heat", 0)),
			Mode: str(state, "mode"), Battery: -1, Signal: -1, Online: true,
		}
		if typ == "heating" {
			d.Kind = "thermostat"
		}
		if on, ok := props["online"].(bool); ok {
			d.Online = on
		}
		if w, ok := props["working"].(bool); ok {
			d.Heating = w
		} else {
			d.Heating = d.Mode != "OFF" && d.Temp < d.Target
		}
		if d.Mode == "BOOST" {
			d.BoostMins = int(num(state, "boost", 0))
		}

		// Find the hardware behind this product.
		var dev map[string]any
		if trvs, _ := props["trvs"].([]any); len(trvs) > 0 {
			id, _ := trvs[0].(string)
			dev = hw[id]
		} else {
			for _, c := range devices {
				if str(c, "type") == "thermostatui" && (dev == nil || obj(c, "props")["zone"] == props["zone"]) {
					dev = c
				}
			}
		}
		if dev != nil {
			dp := obj(dev, "props")
			d.Battery, d.Signal = int(num(dp, "battery", -1)), int(num(dp, "signal", -1))
			if d.Name == "" {
				d.Name = str(obj(dev, "state"), "name")
			}
		}
		d.Schedule = todaySlots(obj(state, "schedule"), now)
		out = append(out, d)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind == "thermostat"
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// todaySlots reads one day of a Hive schedule: {"monday":[{"start":390,"value":{"target":20}}]}
func todaySlots(schedule map[string]any, now time.Time) []Slot {
	day, _ := schedule[strings.ToLower(now.Weekday().String())].([]any)
	type raw struct {
		start  int
		target float64
	}
	var rs []raw
	for _, e := range day {
		m, _ := e.(map[string]any)
		v := obj(m, "value")
		rs = append(rs, raw{int(num(m, "start", 0)), num(v, "target", num(v, "heat", 0))})
	}
	sort.Slice(rs, func(i, j int) bool { return rs[i].start < rs[j].start })
	hhmm := func(m int) string { return fmt.Sprintf("%02d:%02d", (m/60)%24, m%60) }
	mins := now.Hour()*60 + now.Minute()
	var out []Slot
	for i, r := range rs {
		end := 24 * 60
		if i+1 < len(rs) {
			end = rs[i+1].start
		}
		out = append(out, Slot{hhmm(r.start), hhmm(end), r.target, mins >= r.start && mins < end})
	}
	return out
}
