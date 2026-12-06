package main

// Heating module: temperature history.

import (
	"database/sql"
	"time"
)

type Store struct{ db *sql.DB }

type Reading struct {
	T       int64   `json:"t"` // unix seconds
	Temp    float64 `json:"temp"`
	Target  float64 `json:"target"`
	Heating bool    `json:"heating"`
}

type DayHours struct {
	Day   string  `json:"day"` // "Mon"
	Hours float64 `json:"hours"`
}

func newStore(db *sql.DB) (*Store, error) {
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS readings (
		ts INTEGER NOT NULL, id TEXT NOT NULL, temp REAL, target REAL, heating INTEGER,
		PRIMARY KEY (id, ts)) WITHOUT ROWID`)
	if err != nil {
		return nil, err
	}
	// Keep a year of history.
	db.Exec(`DELETE FROM readings WHERE ts < ?`, time.Now().AddDate(-1, 0, 0).Unix())
	return &Store{db}, nil
}

func (s *Store) Add(t time.Time, devices []Device) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	for _, d := range devices {
		tx.Exec(`INSERT OR REPLACE INTO readings VALUES (?,?,?,?,?)`, t.Unix(), d.ID, d.Temp, d.Target, d.Heating)
	}
	return tx.Commit()
}

func (s *Store) History(id string, since time.Time) ([]Reading, error) {
	rows, err := s.db.Query(`SELECT ts, temp, target, heating FROM readings WHERE id = ? AND ts >= ? ORDER BY ts`, id, since.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Reading{}
	for rows.Next() {
		var r Reading
		if err := rows.Scan(&r.T, &r.Temp, &r.Target, &r.Heating); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Week returns hours spent heating on each of the last 7 days, oldest first.
// Each heating reading counts for the time until the next reading (capped at 5 minutes).
func (s *Store) Week(id string, now time.Time) ([]DayHours, error) {
	start := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).AddDate(0, 0, -6)
	rs, err := s.History(id, start)
	if err != nil {
		return nil, err
	}
	secs := map[string]int64{}
	for i, r := range rs {
		if !r.Heating || i+1 == len(rs) {
			continue
		}
		secs[time.Unix(r.T, 0).In(now.Location()).Format("2006-01-02")] += min(rs[i+1].T-r.T, 300)
	}
	out := []DayHours{}
	for i := 0; i < 7; i++ {
		d := start.AddDate(0, 0, i)
		out = append(out, DayHours{d.Format("Mon"), float64(secs[d.Format("2006-01-02")]) / 3600})
	}
	return out, nil
}

func (s *Store) Empty() bool {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM readings`).Scan(&n)
	return n == 0
}
