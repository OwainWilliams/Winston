package main

// The Windows side of the app: tray icon, app window and folder opening.

import (
	_ "embed"
	"os"
	"os/exec"
	"os/signal"

	"fyne.io/systray"
)

//go:embed winston.ico
var trayIcon []byte

// runTray shows the tray icon and blocks until the user chooses Quit.
// When running from source there is no tray; it just waits for Ctrl+C.
func runTray(installed bool, open, addons, updates func()) {
	if !installed {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, os.Interrupt)
		<-stop
		return
	}
	systray.Run(func() {
		systray.SetIcon(trayIcon)
		systray.SetTooltip("Winston")
		show := systray.AddMenuItem("Open Winston", "Show the dashboard")
		folder := systray.AddMenuItem("Open add-ons folder", "Where add-ons are installed")
		update := systray.AddMenuItem("Check for updates", "See whether a newer Winston is available")
		systray.AddSeparator()
		quit := systray.AddMenuItem("Quit", "Stop Winston")
		go func() {
			for {
				select {
				case <-show.ClickedCh:
					open()
				case <-folder.ClickedCh:
					addons()
				case <-update.ClickedCh:
					updates()
				case <-quit.ClickedCh:
					systray.Quit()
				}
			}
		}()
	}, nil)
}

// openWindow shows the dashboard in its own window using Edge's app mode,
// falling back to the default browser.
func openWindow(url string) {
	cmd := exec.Command("cmd", "/c", "start", "", "msedge", "--app="+url)
	hideWindow(cmd)
	if cmd.Run() != nil {
		fallback := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
		hideWindow(fallback)
		fallback.Start()
	}
}

func openFolder(path string) { exec.Command("explorer", path).Start() }

// quitApp stops Winston the same way the tray's Quit does.
func quitApp() { systray.Quit() }

// runInstaller starts a downloaded installer on its own, not as a child of
// Winston, so it carries on when it stops Winston to replace its files.
// It runs without questions and starts Winston again when it finishes.
func runInstaller(path string) error {
	cmd := exec.Command("cmd", "/c", "start", "", path, "/SILENT", "/SUPPRESSMSGBOXES", "/NORESTART")
	hideWindow(cmd)
	return cmd.Run()
}
