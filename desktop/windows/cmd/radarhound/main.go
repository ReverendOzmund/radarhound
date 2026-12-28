//go:build windows

// Radarhound.exe: the Windows app's launcher.
//
//	Radarhound.exe              start the server if it isn't running and open Radarhound in its own window
//	Radarhound.exe --server     just start the server (the Startup shortcut, so the phone app and alerts work)
//	Radarhound.exe --stop       stop the server
//	Radarhound.exe --update     get the newest Radarhound from GitHub and restart the server
//	Radarhound.exe --uninstall  remove the program (asks about your data); add /S to ask nothing and keep it
package main

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"radarhound/windows/internal/win"
)

var root string

func main() {
	exe, _ := os.Executable()
	root = filepath.Dir(exe)
	arg := ""
	if len(os.Args) > 1 {
		arg = strings.ToLower(strings.TrimLeft(os.Args[1], "-/"))
	}
	silent := len(os.Args) > 2 && strings.EqualFold(os.Args[2], "/S")
	switch arg {
	case "", "open":
		open()
	case "server":
		server(false)
	case "stop":
		if win.Stop(root) > 0 {
			win.Msg("The Radarhound server has stopped. The phone app and alerts won't get anything from this PC until you start Radarhound again.", win.MB_ICONINFO)
		} else {
			win.Msg("The Radarhound server wasn't running.", win.MB_ICONINFO)
		}
	case "update":
		update(silent)
	case "uninstall":
		uninstall(silent)
	default:
		win.Msg("Radarhound.exe [--server | --stop | --update | --uninstall]", win.MB_ICONINFO)
	}
}

// server starts it if needed; with wait, it reports a failure to start.
func server(report bool) bool {
	if win.Up() {
		return true
	}
	var p *os.Process
	if !win.Running(root) { // already starting (another click a moment ago): just wait for it
		var err error
		if p, err = win.Start(root); err != nil {
			if report {
				win.Msg("Couldn't start the Radarhound server:\n\n"+err.Error(), win.MB_ICONERROR)
			}
			return false
		}
	}
	if win.WaitUp(p, 150*time.Second) {
		return true
	}
	if report {
		tail := win.LogTail(12)
		if win.Up() {
			return true
		}
		win.Msg("The Radarhound server didn't start.\n\nThe end of its log ("+filepath.Join(win.DataDir(), "server.log")+"):\n\n"+tail, win.MB_ICONERROR)
	}
	return false
}

func open() {
	// the WebView2 shell is the app window when it's installed: it starts the server itself and shows
	// its own "Starting…" page; without it we fall back to a browser window
	if _, err := os.Stat(filepath.Join(root, "radarhound-shell.exe")); err == nil {
		shell := exec.Command(filepath.Join(root, "radarhound-shell.exe"))
		if serr := shell.Start(); serr == nil && shell.Process != nil {
			// Start returning nil only means CreateProcess worked: a shell that dies at once (missing
			// WebView2 runtime, damaged exe) leaves no window -- and the shell is what starts the server.
			// Give it a moment; gone with nothing serving yet means fall through to the browser path.
			done := make(chan struct{})
			go func() { shell.Process.Wait(); close(done) }()
			select {
			case <-done:
			case <-time.After(1500 * time.Millisecond):
				return
			}
			if win.Up() {
				return // it did start and serve; an exit this early was the window being closed
			}
		}
		// the shell exists but wouldn't stay up (quarantined, broken copy): fall through to the browser path
	}
	if win.Up() {
		win.OpenWindow(win.URL + "/")
		return
	}
	win.OpenWindow(win.StartingPage()) // shows "Starting…" and switches over by itself
	server(true)
}

// ---------------------------------------------------------------- update from GitHub
// The program is plain Python (app\) on a bundled Python with its packages; an update swaps app\ for the one on
// GitHub. When the packages changed too (requirements.txt), the new installer is needed instead.
func update(silent bool) {
	if !silent && win.Msg("Update Radarhound now?\n\nIt downloads the newest version from GitHub (about 10 MB) and restarts the server, which takes a minute. Your settings, sightings and history are kept.", win.MB_OKCANCEL|win.MB_ICONQUESTON) != win.IDOK {
		return
	}
	fail := func(msg string) {
		if silent {
			fmt.Fprintln(os.Stderr, msg)
			os.Exit(1)
		}
		win.Msg(msg, win.MB_ICONERROR)
	}
	c := http.Client{Timeout: 5 * time.Minute}
	r, err := c.Get("https://codeload.github.com/" + win.Repo + "/zip/refs/heads/main")
	if err != nil {
		fail("Couldn't download the update: " + err.Error())
		return
	}
	body, err := io.ReadAll(r.Body)
	r.Body.Close()
	if err != nil || r.StatusCode != 200 {
		fail(fmt.Sprintf("Couldn't download the update (%v %d).", err, r.StatusCode))
		return
	}
	z, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		fail("The download wasn't a zip: " + err.Error())
		return
	}
	prefix := ""
	var newReq []byte
	for _, f := range z.File {
		if prefix == "" {
			prefix = f.Name[:strings.Index(f.Name, "/")+1]
		}
		if f.Name == prefix+"requirements.txt" {
			rc, _ := f.Open()
			newReq, _ = io.ReadAll(rc)
			rc.Close()
		}
	}
	oldReq, _ := os.ReadFile(filepath.Join(root, "requirements.txt"))
	norm := func(b []byte) string { return strings.TrimSpace(strings.ReplaceAll(string(b), "\r\n", "\n")) }
	if newReq == nil || norm(newReq) != norm(oldReq) {
		if silent {
			fail("this update needs the new installer")
			return
		}
		if win.Msg("This update needs the new Radarhound installer (it brings new parts Radarhound runs on).\n\nOpen the download page? Get RadarhoundSetup.exe there and run it: it installs over this one and keeps your settings.", win.MB_OKCANCEL|win.MB_ICONINFO) == win.IDOK {
			win.OpenURL(win.ReleaseURL)
		}
		return
	}
	staged := filepath.Join(root, "app.new")
	os.RemoveAll(staged)
	if _, err := win.Unzip(z, staged, prefix+"app/", ""); err != nil {
		os.RemoveAll(staged)
		fail("Couldn't unpack the update: " + err.Error())
		return
	}
	was := win.Running(root) || win.Up()
	win.Stop(root)
	old := filepath.Join(root, "app.old")
	os.RemoveAll(old)
	if err := os.Rename(filepath.Join(root, "app"), old); err != nil {
		os.RemoveAll(staged)
		if was {
			server(false) // back up before reporting: fail() exits in silent mode before anything else runs
		}
		fail("Couldn't replace the old version (is something using its files?): " + err.Error())
		return
	}
	if err := os.Rename(staged, filepath.Join(root, "app")); err != nil {
		os.Rename(old, filepath.Join(root, "app"))
		if was {
			server(false) // the rollback restored the old app: bring it back up before reporting
		}
		fail("Couldn't put the new version in place: " + err.Error())
		return
	}
	os.RemoveAll(old)
	ok := server(!silent)
	if silent {
		if !ok {
			os.Exit(1)
		}
		return
	}
	if ok {
		win.Msg("Radarhound is up to date. Reload Radarhound's window (F5) to see the new version.", win.MB_ICONINFO)
	}
}

// ---------------------------------------------------------------- uninstall
func uninstall(silent bool) {
	if !silent && win.Msg("Uninstall Radarhound from this PC?", win.MB_OKCANCEL|win.MB_ICONQUESTON) != win.IDOK {
		return
	}
	win.StopShell(root) // the app window runs from this folder: left running, rmdir below skips the locked
	// exe and the install dir survives the uninstall with no warning. First, because the shell's serve()
	// can restart the server: stopped second, it could bring it back between the two.
	win.Stop(root)
	win.RemoveShortcuts()
	win.Unregister()
	data := filepath.Dir(win.DataDir())
	dropData := !silent && win.Msg("Delete your Radarhound data as well (settings, sightings and photos, radar and heat history)?\n\nNo keeps it, for a later reinstall. It's in "+data, win.MB_YESNO|win.MB_ICONQUESTON|win.MB_DEFBUTTON2) == win.IDYES
	// this program is running from the folder being removed: a hidden cmd removes it once we've exited
	script := `ping -n 3 127.0.0.1 >nul & rmdir /s /q "` + root + `"`
	if dropData {
		script += ` & rmdir /s /q "` + data + `"`
	}
	if !silent { // before the clean-up starts: it waits for this program to exit
		win.Msg("Radarhound has been uninstalled.", win.MB_ICONINFO)
	}
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000, CmdLine: `cmd.exe /c "` + script + `"`}
	cmd.Dir = os.TempDir()
	cmd.Start()
}
