//go:build windows

// RadarhoundSetup.exe: installs Radarhound for the current user (no admin), with its own Python, into
// %LOCALAPPDATA%\Programs\Radarhound. Running it again updates in place; data is kept either way.
//
//	RadarhoundSetup.exe        asks, installs, opens Radarhound
//	RadarhoundSetup.exe /S     installs without asking or opening anything (scripts, tests)
package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"radarhound/windows/internal/win"
)

//go:embed payload.zip
var payload []byte

var version = "dev" // set by build.sh

func main() {
	silent := false
	for _, a := range os.Args[1:] {
		if strings.EqualFold(a, "/S") || strings.EqualFold(a, "--silent") {
			silent = true
		}
	}
	root := win.InstallDir()
	fail := func(msg string) {
		if silent {
			os.Stderr.WriteString(msg + "\n")
			os.Exit(1)
		}
		win.Msg(msg, win.MB_ICONERROR)
		os.Exit(1)
	}
	_, statErr := os.Stat(filepath.Join(root, "Radarhound.exe"))
	again := statErr == nil
	if !silent {
		q := "Install Radarhound " + version + "?\n\n" +
			"It installs for you only (no admin needed) and adds Radarhound to the Start menu and the desktop. " +
			"Its server starts when you sign in, so the phone app and storm alerts keep working while this PC is on.\n\n" +
			"Windows may ask whether to let \"radarhound-server\" use the network: allow it on private networks so your phone can reach it."
		if again {
			q = "Update Radarhound to " + version + "?\n\nYour settings, sightings and history are kept."
		}
		if win.Msg(q, win.MB_OKCANCEL|win.MB_ICONQUESTON) != win.IDOK {
			return
		}
	}
	win.StopShell(root) // the shell exe would fail the unzip over it while running, and the shell's serve()
	win.Stop(root)      // can restart the server -- so the window goes first, then the server it may bring back
	z, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		fail("This installer is damaged: " + err.Error())
	}
	for _, d := range []string{"app", "python", "app.new", "app.old"} { // fresh copies; nothing of yours lives here
		os.RemoveAll(filepath.Join(root, d))
	}
	size, err := win.Unzip(z, root, "", "")
	if err != nil {
		fail("Couldn't install into " + root + ":\n\n" + err.Error())
	}
	exe := filepath.Join(root, "Radarhound.exe")
	links := []win.Shortcut{
		{filepath.Join(win.StartMenuDir(), "Radarhound.lnk"), exe, "", "Australian weather radar, forecasts and warnings"},
		{filepath.Join(win.StartMenuDir(), "Update Radarhound.lnk"), exe, "--update", "Get the newest Radarhound from GitHub"},
		{filepath.Join(win.StartMenuDir(), "Stop the Radarhound server.lnk"), exe, "--stop", "Stop the server until Radarhound is opened again"},
		{filepath.Join(win.StartMenuDir(), "Uninstall Radarhound.lnk"), exe, "--uninstall", "Remove Radarhound from this PC"},
		{win.DesktopLink(), exe, "", "Australian weather radar, forecasts and warnings"},
		{win.StartupLink(), exe, "--server", "Starts the Radarhound server when you sign in"},
	}
	linkErr := win.MakeShortcuts(root, links)
	win.Register(root, version, int(size/1024))
	if silent {
		if linkErr != nil {
			os.Stderr.WriteString("shortcuts: " + linkErr.Error() + "\n")
		}
		return
	}
	if linkErr != nil {
		win.Msg("Radarhound is installed, but the Start menu and desktop shortcuts couldn't be made:\n\n"+linkErr.Error()+
			"\n\nStart it from "+exe, win.MB_ICONWARN)
	}
	exec.Command(exe).Start()
}
