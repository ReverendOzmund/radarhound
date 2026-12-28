//go:build windows

// RadarhoundShell.exe: Radarhound in a proper window. A native WebView2 shell (Edge WebView2, which ships
// with Windows 10/11) around the same page the browser window gets — its own taskbar entry, no Chromium
// needed. Starts the server if it isn't running, shows a "Starting…" page meanwhile, and switches over.
//
//	RadarhoundShell.exe   open Radarhound (starting the server if needed)
package main

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	webview "github.com/jchv/go-webview2"

	"radarhound/windows/internal/win"
)

var root string

func main() {
	exe, _ := os.Executable()
	root = filepath.Dir(exe)

	w := webview.NewWithOptions(webview.WebViewOptions{
		WindowOptions: webview.WindowOptions{
			Title:  "Radarhound",
			Width:  1280,
			Height: 860,
			Center: true,
		},
	})
	defer w.Destroy()

	go serve(w)

	w.Run()
}

// the page shown while the server comes up
const pageStyle = `<!doctype html><meta charset="utf-8"><title>Radarhound</title>` +
	`<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0d1321;color:#d7e0ec;` +
	`font:15px/1.5 system-ui;white-space:pre-wrap;text-align:center">`

func serve(w webview.WebView) {
	// WebView2 is COM on the message-loop thread: navigate through Dispatch or the call is dropped
	navigate := func(url string) { w.Dispatch(func() { w.Navigate(url) }) }

	set := func(text string) {
		navigate("data:text/html," + urlEsc(pageStyle+
			`<div><h2 style="font-weight:600">Radarhound</h2><p style="opacity:.75">`+text+`</p></div>`))
	}

	if win.Up() {
		navigate(win.URL + "/")
		return
	}
	set("Starting the server…")
	if !win.Running(root) { // already starting (the launcher was clicked a moment ago): just wait for it
		if _, err := win.Start(root); err != nil {
			set("Couldn't start the Radarhound server:\n\n" + urlEsc(err.Error()))
			return
		}
	}
	for i := 0; i < 150; i++ {
		time.Sleep(time.Second)
		if i == 10 {
			set("Starting the server… (first launch can take a minute)")
		}
		if win.Up() {
			navigate(win.URL + "/")
			return
		}
	}
	// two and a half minutes: show what the log says, same as the launcher
	set("The server didn't start.\n\nThe end of its log (" + urlEsc(filepath.Join(win.DataDir(), "server.log")) +
		"):\n\n" + urlEsc(win.LogTail(12)))
}

// urlEsc escapes the few characters that would break a data: URL
func urlEsc(s string) string {
	r := strings.NewReplacer("#", "%23", "&", "%26", "+", "%2B")
	return r.Replace(s)
}
