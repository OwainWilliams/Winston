package main

import (
	"encoding/json"
	"testing"
	"time"
)

const sample = `{
 "products": [
  {"id":"p1","type":"heating","props":{"temperature":19.5,"working":true,"online":true,"zone":"z1"},
   "state":{"name":"Thermostat","mode":"SCHEDULE","target":20,
    "schedule":{"sunday":[{"start":1350,"value":{"target":16}},{"start":390,"value":{"target":20}}]}}},
  {"id":"p2","type":"trvcontrol","props":{"temperature":18.2,"online":true,"trvs":["d2"]},
   "state":{"name":"Living room","mode":"BOOST","target":22,"boost":25}},
  {"id":"p3","type":"hotwater","props":{},"state":{"name":"Hot water","mode":"OFF"}}
 ],
 "devices": [
  {"id":"d1","type":"thermostatui","props":{"battery":80,"signal":90,"zone":"z1"},"state":{"name":"Thermostat"}},
  {"id":"d2","type":"trv","props":{"battery":12,"signal":55},"state":{"name":"Living room TRV"}}
 ]}`

func TestParseHive(t *testing.T) {
	var all struct{ Products, Devices []map[string]any }
	if err := json.Unmarshal([]byte(sample), &all); err != nil {
		t.Fatal(err)
	}
	sunday := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	ds := parseHive(all.Products, all.Devices, sunday)
	if len(ds) != 2 {
		t.Fatalf("want 2 heating devices, got %d", len(ds))
	}
	th, rad := ds[0], ds[1]
	if th.Kind != "thermostat" || th.Temp != 19.5 || th.Target != 20 || !th.Heating || th.Battery != 80 {
		t.Errorf("thermostat wrong: %+v", th)
	}
	if len(th.Schedule) != 2 || th.Schedule[0].Start != "06:30" || th.Schedule[0].End != "22:30" || !th.Schedule[0].Now {
		t.Errorf("schedule wrong: %+v", th.Schedule)
	}
	if rad.Kind != "radiator" || rad.Name != "Living room" || rad.Battery != 12 || rad.BoostMins != 25 || !rad.Heating {
		t.Errorf("radiator wrong: %+v", rad)
	}
}

func TestApplyChange(t *testing.T) {
	d := Device{Mode: "SCHEDULE", Target: 18}
	applyChange(&d, map[string]string{"mode": "BOOST", "boost": "30", "target": "22.0"})
	if d.Mode != "BOOST" || d.BoostMins != 30 || d.Target != 22 {
		t.Fatalf("boost not applied: %+v", d)
	}
	applyChange(&d, map[string]string{"mode": "OFF"})
	if d.Mode != "OFF" || d.BoostMins != 0 || d.Target != 22 {
		t.Fatalf("off not applied: %+v", d)
	}
}
