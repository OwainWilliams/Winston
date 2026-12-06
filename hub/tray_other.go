//go:build !windows

package main

import (
	"os"
	"os/signal"
)

// Off Windows (development) there is no tray: run until Ctrl+C.
func runTray(installed bool, open, addons func()) {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)
	<-stop
}

func openWindow(url string)  {}
func openFolder(path string) {}
