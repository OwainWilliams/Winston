package main

// Demo mode: a pretend house, so you can try the app without a Hive account.

import (
	"math"
	"strconv"
	"sync"
	"time"
)

type demoSource struct {
	mu      sync.Mutex
	devices []Device
}

func newDemo() *demoSource {
	slots := func(a, b, c, d float64) []Slot {
		s := []Slot{{"06:30", "13:00", a, false}, {"13:00", "17:00", b, false}, {"17:00", "22:30", c, false}, {"22:30", "00:00", d, false}}
		now := time.Now().Format("15:04")
		for i := range s {
			s[i].Now = now >= s[i].Start && (now < s[i].End || s[i].End == "00:00")
		}
		return s
	}
	dev := func(id, kind, name string, temp, target float64, mode string, batt, signal int) Device {
		t := "trvcontrol"
		if kind == "thermostat" {
			t = "heating"
		}
		return Device{ID: id, HiveType: t, Kind: kind, Name: name, Temp: temp, Target: target, Mode: mode,
			Battery: batt, Signal: signal, Online: true, Schedule: slots(target, 18, 21, 16)}
	}
	return &demoSource{devices: []Device{
		dev("demo-thermostat", "thermostat", "Hallway", 19.5, 20, "SCHEDULE", 78, 90),
		dev("demo-living", "radiator", "Living room", 19.2, 20.5, "SCHEDULE", 84, 85),
		dev("demo-kitchen", "radiator", "Kitchen", 20.1, 19, "SCHEDULE", 71, 80),
		dev("demo-bedroom", "radiator", "Main bedroom", 17.8, 18, "SCHEDULE", 66, 55),
		dev("demo-office", "radiator", "Office", 18.4, 20, "MANUAL", 92, 88),
		dev("demo-bathroom", "radiator", "Bathroom", 21.0, 20, "SCHEDULE", 12, 82),
		dev("demo-spare", "radiator", "Spare room", 15.6, 7, "OFF", 58, 50),
	}}
}

func (d *demoSource) Devices() ([]Device, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.devices {
		v := &d.devices[i]
		v.Heating = v.Mode != "OFF" && v.Temp < v.Target
		if v.Heating { // rooms warm up while heating and cool slowly otherwise
			v.Temp += 0.1
		} else if v.Temp > 15 {
			v.Temp -= 0.05
		}
		v.Temp = math.Round(v.Temp*100) / 100
	}
	return append([]Device(nil), d.devices...), nil
}

func (d *demoSource) Set(dev Device, values map[string]string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.devices {
		v := &d.devices[i]
		if v.ID != dev.ID {
			continue
		}
		if t, err := strconv.ParseFloat(values["target"], 64); err == nil {
			v.Target = t
		}
		if m := values["mode"]; m != "" {
			v.Mode = m
		}
		v.BoostMins, _ = strconv.Atoi(values["boost"])
		v.Heating = v.Mode != "OFF" && v.Temp < v.Target
	}
	return nil
}

// seedDemo fills a week of made-up history so the charts have something to show.
func seedDemo(s *Store, devices []Device) {
	s.db.Exec("PRAGMA synchronous=OFF")
	defer s.db.Exec("PRAGMA synchronous=FULL")
	now := time.Now()
	for t := now.Add(-7 * 24 * time.Hour); t.Before(now); t = t.Add(5 * time.Minute) {
		h := float64(t.Hour()) + float64(t.Minute())/60
		target := 17.0
		if (h >= 6.5 && h < 9) || (h >= 16 && h < 22) {
			target = 20
		}
		batch := make([]Device, len(devices))
		for i, d := range devices {
			wave := math.Sin((h-9+float64(i))/24*2*math.Pi) * 0.8
			d.Target = target
			d.Temp = math.Round((target+0.4+wave)*10) / 10
			d.Heating = d.Temp < d.Target && d.Mode != "OFF"
			batch[i] = d
		}
		s.Add(t, batch)
	}
}
