//go:build windows

// Package win holds what the Radarhound launcher and its installer share: where things live, starting and
// stopping the server, shortcuts, the Add/Remove Programs entry and message boxes.
package win

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	URL        = "http://127.0.0.1:8686"
	ServerExe  = "radarhound-server.exe" // python.exe, renamed so Task Manager and the firewall prompt say what it is
	ShellExe   = "radarhound-shell.exe"  // the WebView2 app window
	UninstKey  = `Software\Microsoft\Windows\CurrentVersion\Uninstall\Radarhound`
	Repo       = "ReverendOzmund/radarhound"
	ReleaseURL = "https://github.com/" + Repo + "/releases/latest"

	createNoWindow        = 0x08000000
	createNewProcessGroup = 0x00000200
	stillActive           = 259 // GetExitCodeProcess returns this while the process lives
)

// InstallDir is where the program goes (per user, so no admin prompt); DataDir is kept apart from it so a
// reinstall or uninstall of the program never touches sightings, history or settings.
func InstallDir() string { return filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Radarhound") }
func DataDir() string    { return filepath.Join(os.Getenv("LOCALAPPDATA"), "Radarhound", "data") }

// ---------------------------------------------------------------- message boxes

const (
	MB_OK          = 0x0
	MB_OKCANCEL    = 0x1
	MB_YESNO       = 0x4
	MB_ICONERROR   = 0x10
	MB_ICONWARN    = 0x30
	MB_ICONINFO    = 0x40
	MB_ICONQUESTON = 0x20
	MB_DEFBUTTON2  = 0x100
	IDOK           = 1
	IDYES          = 6
)

func Msg(text string, flags uint32) int {
	t, _ := windows.UTF16PtrFromString(text)
	c, _ := windows.UTF16PtrFromString("Radarhound")
	r, _ := windows.MessageBox(0, t, c, flags|0x00010000) // MB_SETFOREGROUND
	return int(r)
}

// ---------------------------------------------------------------- the server

// Up says whether a Radarhound server answers on 8686 (this one, or one in Docker: either will do).
func Up() bool {
	c := http.Client{Timeout: 2 * time.Second}
	r, err := c.Get(URL + "/static/manifest.json") // open even when the server has a password
	if err != nil {
		return false
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(r.Body, 4096))
	return r.StatusCode == 200 && bytes.Contains(bytes.ToLower(b), []byte("radarhound"))
}

// imagePIDs lists running copies of the exe at `want` (matched by full path, so another install's copy
// or a same-named exe elsewhere doesn't count).
func imagePIDs(want string) []uint32 {
	want = strings.ToLower(want)
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	var out []uint32
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		if !strings.EqualFold(windows.UTF16ToString(e.ExeFile[:]), filepath.Base(want)) {
			continue
		}
		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, e.ProcessID)
		if err != nil {
			continue
		}
		buf := make([]uint16, 1024)
		n := uint32(len(buf))
		if windows.QueryFullProcessImageName(h, 0, &buf[0], &n) == nil && strings.ToLower(windows.UTF16ToString(buf[:n])) == want {
			out = append(out, e.ProcessID)
		}
		windows.CloseHandle(h)
	}
	return out
}

func serverPIDs(root string) []uint32 { return imagePIDs(filepath.Join(root, "python", ServerExe)) }
func shellPIDs(root string) []uint32  { return imagePIDs(filepath.Join(root, ShellExe)) }

func Running(root string) bool { return len(serverPIDs(root)) > 0 }

func terminate(pids []uint32) int {
	n := 0
	for _, pid := range pids {
		h, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, pid)
		if err != nil {
			continue
		}
		if windows.TerminateProcess(h, 0) == nil {
			windows.WaitForSingleObject(h, 5000)
			n++
		}
		windows.CloseHandle(h)
	}
	for _, pid := range pids { // anything that ignored the first pass (hung in a driver, say) gets one more
		h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
		if err != nil {
			continue // already gone
		}
		var code uint32
		windows.GetExitCodeProcess(h, &code)
		if code == stillActive {
			windows.TerminateProcess(h, 0)
			windows.WaitForSingleObject(h, 5000)
		}
		windows.CloseHandle(h)
	}
	return n
}

// Stop ends this install's server (and only it). Returns how many were stopped.
func Stop(root string) int { return terminate(serverPIDs(root)) }

// StopShell ends this install's app window(s) (and only those; the server they started keeps running).
// Needed before anything replaces or deletes radarhound-shell.exe: a running exe holds a share lock,
// so an unzip over it fails mid-way and leaves a half-installed program behind.
func StopShell(root string) int { return terminate(shellPIDs(root)) }

// windowsZone turns Windows' time zone name into the Australian IANA one Radarhound wants.
func windowsZone() string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\TimeZoneInformation`, registry.QUERY_VALUE)
	if err == nil {
		defer k.Close()
		if name, _, err := k.GetStringValue("TimeZoneKeyName"); err == nil {
			switch strings.TrimRight(name, "\x00") {
			case "AUS Central Standard Time":
				return "Australia/Darwin"
			case "Cen. Australia Standard Time":
				return "Australia/Adelaide"
			case "E. Australia Standard Time":
				return "Australia/Brisbane"
			case "AUS Eastern Standard Time":
				return "Australia/Sydney"
			case "Tasmania Standard Time":
				return "Australia/Hobart"
			case "Aus Central W. Standard Time":
				return "Australia/Eucla"
			case "Lord Howe Standard Time":
				return "Australia/Lord_Howe"
			}
		}
	}
	return "Australia/Perth"
}

// Start runs the server hidden, logging to the data folder. It keeps running after the launcher exits.
func Start(root string) (*os.Process, error) {
	data := DataDir()
	if err := os.MkdirAll(data, 0o755); err != nil {
		return nil, err
	}
	logp := filepath.Join(data, "server.log")
	if fi, err := os.Stat(logp); err == nil && fi.Size() > 5<<20 {
		os.Remove(logp + ".old")
		os.Rename(logp, logp+".old")
	}
	f, err := os.OpenFile(logp, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fmt.Fprintf(f, "\n---- Radarhound server starting %s ----\n", time.Now().Format(time.RFC3339))
	cmd := exec.Command(filepath.Join(root, "python", ServerExe), "-m", "app.serve")
	cmd.Dir = root
	env := []string{}
	for _, e := range os.Environ() { // a stray PYTHONPATH/PYTHONHOME from another Python must not leak in
		u := strings.ToUpper(e)
		if strings.HasPrefix(u, "PYTHONPATH=") || strings.HasPrefix(u, "PYTHONHOME=") {
			continue
		}
		env = append(env, e)
	}
	cmd.Env = append(env, "DATA_DIR="+data, "RADARHOUND_INSTALL=windows", "TZ_NAME="+windowsZone(),
		"PYTHONUTF8=1", "PYTHONUNBUFFERED=1", "PYTHONDONTWRITEBYTECODE=")
	cmd.Stdout, cmd.Stderr = f, f
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow | createNewProcessGroup}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return cmd.Process, nil
}

// LogTail is the end of the server log, for telling someone why it didn't start.
func LogTail(lines int) string {
	b, err := os.ReadFile(filepath.Join(DataDir(), "server.log"))
	if err != nil {
		return ""
	}
	all := strings.Split(strings.TrimRight(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n"), "\n")
	if len(all) > lines {
		all = all[len(all)-lines:]
	}
	return strings.Join(all, "\n")
}

// WaitUp waits for the server to answer, giving up early if the process it started has exited.
func WaitUp(p *os.Process, d time.Duration) bool {
	done := make(chan struct{})
	if p != nil {
		go func() { p.Wait(); close(done) }()
	}
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if Up() {
			return true
		}
		select {
		case <-done:
			return Up()
		case <-time.After(700 * time.Millisecond):
		}
	}
	return false
}

// ---------------------------------------------------------------- opening Radarhound

// OpenWindow shows url in its own window (Edge, Chrome or Brave app mode), else in the default browser.
func OpenWindow(url string) {
	pf, pf86, lad := os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")
	for _, b := range []string{
		filepath.Join(pf86, `Microsoft\Edge\Application\msedge.exe`), filepath.Join(pf, `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(pf, `Google\Chrome\Application\chrome.exe`), filepath.Join(pf86, `Google\Chrome\Application\chrome.exe`),
		filepath.Join(lad, `Google\Chrome\Application\chrome.exe`),
		filepath.Join(pf, `BraveSoftware\Brave-Browser\Application\brave.exe`), filepath.Join(lad, `BraveSoftware\Brave-Browser\Application\brave.exe`),
	} {
		if _, err := os.Stat(b); err == nil {
			if exec.Command(b, "--app="+url).Start() == nil {
				return
			}
		}
	}
	OpenURL(url)
}

func OpenURL(url string) {
	verb, _ := windows.UTF16PtrFromString("open")
	u, _ := windows.UTF16PtrFromString(url)
	windows.ShellExecute(0, verb, u, nil, nil, windows.SW_SHOWNORMAL)
}

// StartingPage is a local page that shows while the server starts and switches to it once it answers.
func StartingPage() string {
	p := filepath.Join(DataDir(), "starting.html")
	os.MkdirAll(DataDir(), 0o755)
	os.WriteFile(p, []byte(`<!doctype html><html><head><meta charset="utf-8"><title>Radarhound</title>
<style>body{background:#0f1a20;color:#d6e2e4;font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}
div{text-align:center;max-width:420px;padding:20px}h1{color:#f2a93b;font-weight:700;margin:.2em 0}small{color:#8aa0a6}
i{display:inline-block;width:42px;height:42px;border:4px solid #26404c;border-top-color:#f2a93b;border-radius:50%;animation:s 1s linear infinite}
@keyframes s{to{transform:rotate(360deg)}}</style></head><body><div><i></i><h1>Radarhound</h1><p id="m">Starting the server…</p>
<small id="s">The first start takes up to a minute.</small></div><script>
const U="`+URL+`",t0=Date.now();
function poll(){const im=new Image();im.onload=()=>location.replace(U+"/");im.onerror=()=>{
if(Date.now()-t0>120000){document.getElementById("m").textContent="The server hasn't started.";
document.getElementById("s").innerHTML="Its log is in %LOCALAPPDATA%\\Radarhound\\data\\server.log. Try Radarhound from the Start menu again.";return}
setTimeout(poll,800)};im.src=U+"/static/icon-192.png?"+Date.now()}poll();</script></body></html>`), 0o644)
	return "file:///" + filepath.ToSlash(p)
}

// ---------------------------------------------------------------- shortcuts and Add/Remove Programs

type Shortcut struct{ Path, Target, Args, Desc string }

func knownFolder(id *windows.KNOWNFOLDERID) string {
	p, err := windows.KnownFolderPath(id, 0)
	if err != nil {
		return ""
	}
	return p
}

func StartMenuDir() string {
	return filepath.Join(knownFolder(windows.FOLDERID_Programs), "Radarhound")
}
func DesktopLink() string {
	return filepath.Join(knownFolder(windows.FOLDERID_Desktop), "Radarhound.lnk")
}
func StartupLink() string {
	return filepath.Join(knownFolder(windows.FOLDERID_Startup), "Radarhound server.lnk")
}

func psq(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

// MakeShortcuts writes .lnk files with one hidden PowerShell call (WScript.Shell does the work).
func MakeShortcuts(root string, links []Shortcut) error {
	var sb strings.Builder
	sb.WriteString("$ErrorActionPreference='Stop';$w=New-Object -ComObject WScript.Shell;")
	for _, l := range links {
		os.MkdirAll(filepath.Dir(l.Path), 0o755)
		fmt.Fprintf(&sb, "$s=$w.CreateShortcut(%s);$s.TargetPath=%s;$s.Arguments=%s;$s.WorkingDirectory=%s;$s.IconLocation=%s;$s.Description=%s;$s.Save();",
			psq(l.Path), psq(l.Target), psq(l.Args), psq(root), psq(l.Target+",0"), psq(l.Desc))
	}
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", sb.String())
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func RemoveShortcuts() {
	os.RemoveAll(StartMenuDir())
	os.Remove(DesktopLink())
	os.Remove(StartupLink())
}

func Register(root, version string, sizeKB int) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, UninstKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	exe := filepath.Join(root, "Radarhound.exe")
	k.SetStringValue("DisplayName", "Radarhound")
	k.SetStringValue("DisplayVersion", version)
	k.SetStringValue("Publisher", "ReverendOzmund")
	k.SetStringValue("DisplayIcon", exe+",0")
	k.SetStringValue("InstallLocation", root)
	k.SetStringValue("UninstallString", `"`+exe+`" --uninstall`)
	k.SetStringValue("QuietUninstallString", `"`+exe+`" --uninstall /S`)
	k.SetStringValue("URLInfoAbout", "https://github.com/"+Repo)
	k.SetDWordValue("NoModify", 1)
	k.SetDWordValue("NoRepair", 1)
	k.SetDWordValue("EstimatedSize", uint32(sizeKB))
	return nil
}

func Unregister() { registry.DeleteKey(registry.CURRENT_USER, UninstKey) }

// ---------------------------------------------------------------- unpacking

// Unzip writes the zip's files under dest; strip drops that leading folder from each name, only takes
// names starting with it, and sub (after strip) limits it to one folder.
func Unzip(r *zip.Reader, dest, strip, sub string) (int64, error) {
	var total int64
	for _, f := range r.File {
		name := f.Name
		if strip != "" {
			if !strings.HasPrefix(name, strip) {
				continue
			}
			name = strings.TrimPrefix(name, strip)
		}
		if sub != "" && !strings.HasPrefix(name, sub) {
			continue
		}
		if name == "" || strings.Contains(name, "..") {
			continue
		}
		out := filepath.Join(dest, filepath.FromSlash(name))
		if f.FileInfo().IsDir() {
			os.MkdirAll(out, 0o755)
			continue
		}
		if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
			return total, err
		}
		rc, err := f.Open()
		if err != nil {
			return total, err
		}
		w, err := os.Create(out)
		if err != nil {
			rc.Close()
			return total, err
		}
		n, err := io.Copy(w, rc)
		rc.Close()
		w.Close()
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

func Itoa(n int) string { return strconv.Itoa(n) }
