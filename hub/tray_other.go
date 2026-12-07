//go:build !windows

package main

import (
	"errors"
	"os"
	"os/signal"
)

// Off Windows (development) there is no tray: run until Ctrl+C.
func runTray(installed bool, open, addons, updates func()) {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)
	<-stop
}

func openWindow(url string)  {}
func openFolder(path string) {}
func quitApp()               { os.Exit(0) }

func runInstaller(path string) error { return errors.New("updates install on Windows only") }
