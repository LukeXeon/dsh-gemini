//! Gemini.app process control: locate, launch hidden, hide/unhide, quit.
//!
//! Process discovery uses libproc (executable path) instead of NSRunningApplication's lists,
//! which are only refreshed on the main run loop and go stale on the driver thread.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use parking_lot::Mutex;

use super::ax::El;
use super::virtual_display::VirtualDisplayHandle;

#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(max_displays: u32, active_displays: *mut u32, display_count: *mut u32) -> i32;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
}

/// Bottom-right 1px corner across all active displays (in global AX screen coordinates).
/// Placing a window's top-left here leaves at most a 1px corner inside the screen edge.
pub fn offscreen_corner() -> (f64, f64) {
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let ok = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) } == 0 && count > 0;
    let displays: &[u32] = if ok { &ids[..count as usize] } else { &[unsafe { CGMainDisplayID() }] };
    let mut best: Option<(f64, f64)> = None;
    for &d in displays {
        let b = unsafe { CGDisplayBounds(d) };
        if b.w <= 0.0 || b.h <= 0.0 {
            continue;
        }
        let corner = ((b.x + b.w - 1.0).round(), (b.y + b.h - 1.0).round());
        best = match best {
            None => Some(corner),
            Some(cur) if corner.0 > cur.0 || (corner.0 == cur.0 && corner.1 > cur.1) => Some(corner),
            Some(cur) => Some(cur),
        };
    }
    best.unwrap_or((1439.0, 899.0))
}

fn is_near_corner(pos: (f64, f64), corner: (f64, f64)) -> bool {
    (pos.0 - corner.0).abs() <= 48.0 && (pos.1 - corner.1).abs() <= 48.0
}

fn is_settings_window_node(n: &super::ax::Node) -> bool {
    let t = n.title.trim();
    let id = n.id.trim();
    t.eq_ignore_ascii_case("settings")
        || t.eq_ignore_ascii_case("usage limits")
        || matches!(t, "设置" | "設定" | "用量限额" | "用量限制")
        || id.contains("Settings")
        || id.contains("settings")
}

fn primary_window(pid: i32) -> Option<El> {
    let app = El::app(pid);
    let mut fallback = None;
    for w in app.windows() {
        let n = w.node();
        if n.subrole == "AXStandardWindow" && n.title.starts_with("Gemini") && !is_settings_window_node(&n) {
            return Some(w);
        }
        if fallback.is_none() && n.subrole == "AXStandardWindow" && !is_settings_window_node(&n) {
            fallback = Some(w);
        }
    }
    fallback
}

/// Move Gemini's main window onto the virtual display (keeping the window visible so SwiftUI
/// rendering, AXShowMenu context menus, and confirmation dialogs all work natively without
/// ever touching the user's physical displays).
pub fn park_on_virtual_display(
    vdisp: &VirtualDisplayHandle,
    saved_pos: &Mutex<Option<(f64, f64)>>,
) -> bool {
    let _focus = FocusPreserver::capture(true);
    let Some(bounds) = vdisp.bounds() else {
        return false;
    };
    let Some(p) = pid() else {
        return false;
    };
    let app_el = El::app(p);
    // Only unhide when Gemini is actually hidden — calling `unhide()` unconditionally on an
    // already-visible app causes AppKit/WindowServer to reorder windows and disturb focus.
    if app_el.bool_attr("AXHidden") == Some(true) {
        let _ = app_el.set_bool("AXHidden", false);
    }
    if let Some(a) = running_app() {
        if a.isHidden() {
            a.unhide();
        }
    }

    // Keep any auxiliary standard window (e.g. persistent SettingsWindow) parked on the virtual display too.
    for aux in app_el.windows() {
        let n = aux.node();
        if n.subrole == "AXStandardWindow" && is_settings_window_node(&n) {
            park_auxiliary_window(&aux, Some(vdisp));
        }
    }

    let Some(w) = primary_window(p) else {
        return false;
    };
    let corner = offscreen_corner();
    let cur_pos = w.point_attr("AXPosition");
    let cur_size = w.size_attr("AXSize");
    if let Some(cur) = cur_pos {
        if !bounds.contains_point(cur.0, cur.1) && !is_near_corner(cur, corner) {
            *saved_pos.lock() = Some(cur);
        }
    }
    if let Some((tx, ty, tw, th)) = vdisp.target_window_frame(cur_size) {
        let needs_resize = cur_size
            .map(|(cw, ch)| (cw - tw).abs() > 2.0 || (ch - th).abs() > 2.0)
            .unwrap_or(true);
        if needs_resize {
            let _ = w.set_size("AXSize", tw, th);
        }
        let needs_move = cur_pos
            .map(|(cx, cy)| (cx - tx).abs() > 2.0 || (cy - ty).abs() > 2.0)
            .unwrap_or(true);
        if needs_move {
            let _ = w.set_point("AXPosition", tx, ty);
        }
        return true;
    }
    false
}

/// Move an auxiliary window (such as Gemini's `SettingsWindow`) onto the virtual display
/// (or offscreen corner in legacy fallback mode) without disturbing `saved_pos`.
pub fn park_auxiliary_window(win: &El, vdisp: Option<&VirtualDisplayHandle>) {
    if let Some(vd) = vdisp.filter(|v| v.is_active()) {
        if let Some(b) = vd.bounds() {
            if let Some((cx, cy)) = win.point_attr("AXPosition") {
                if b.contains_point(cx, cy) {
                    return;
                }
            }
            let x = (b.x + 80.0).round();
            let y = (b.y + 48.0).round();
            let _ = win.set_point("AXPosition", x, y);
            return;
        }
    }
    let corner = offscreen_corner();
    let _ = win.set_point("AXPosition", corner.0, corner.1);
}

/// Returns true if Gemini's main window is currently positioned inside the virtual display.
pub fn is_on_virtual_display(vdisp: &VirtualDisplayHandle) -> bool {
    let Some(bounds) = vdisp.bounds() else {
        return false;
    };
    let Some(p) = pid() else {
        return false;
    };
    let Some(w) = primary_window(p) else {
        return false;
    };
    w.point_attr("AXPosition")
        .map(|(x, y)| bounds.contains_point(x, y))
        .unwrap_or(false)
}

/// Restore Gemini's main window from the virtual display or 1px corner back to the user's
/// primary physical display.
pub fn restore_to_primary_display(
    vdisp: Option<&VirtualDisplayHandle>,
    saved_pos: &Mutex<Option<(f64, f64)>>,
) {
    let Some(p) = pid() else { return };
    let Some(w) = primary_window(p) else { return };
    let corner = offscreen_corner();
    let vbounds = vdisp.and_then(|v| v.bounds());
    let cur = w.point_attr("AXPosition");
    let is_parked = |pt: (f64, f64)| {
        is_near_corner(pt, corner)
            || vbounds.map(|b| b.contains_point(pt.0, pt.1)).unwrap_or(false)
    };
    let target = saved_pos.lock().take().filter(|pos| !is_parked(*pos));
    if let Some((x, y)) = target {
        let _ = w.set_point("AXPosition", x, y);
    } else if cur.map(is_parked).unwrap_or(false) {
        let main = unsafe { CGDisplayBounds(CGMainDisplayID()) };
        let fx = (main.x + 120.0).round();
        let fy = (main.y + 80.0).round();
        let _ = w.set_point("AXPosition", fx, fy);
    }
}

/// Move Gemini's main window to the bottom-right 1px corner (remembering its prior position)
/// and hide the app so even a momentary OS/app unhide won't flash the window across the screen.
pub fn park_and_hide(saved_pos: &Mutex<Option<(f64, f64)>>) -> bool {
    if let Some(p) = pid() {
        if let Some(w) = primary_window(p) {
            let corner = offscreen_corner();
            if let Some(cur) = w.point_attr("AXPosition") {
                if !is_near_corner(cur, corner) {
                    *saved_pos.lock() = Some(cur);
                }
            }
            let _ = w.set_point("AXPosition", corner.0, corner.1);
        }
    }
    hide()
}

pub const BUNDLE_ID: &str = "com.google.GeminiMacOS";

static LAST_PID: AtomicI32 = AtomicI32::new(0);
static LAST_NON_GEMINI_FRONT_PID: AtomicI32 = AtomicI32::new(0);

/// Sample the user's current frontmost application PID when it is NOT Gemini.app,
/// updating `LAST_NON_GEMINI_FRONT_PID` so focus can be restored instantaneously if Gemini
/// ever self-activates while parked on the virtual display.
pub fn record_frontmost_non_gemini() -> Option<i32> {
    let gemini_pid = pid();
    let front_pid = NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|a| a.processIdentifier())
        .filter(|&fp| fp > 0);
    if let Some(fp) = front_pid {
        if Some(fp) != gemini_pid {
            LAST_NON_GEMINI_FRONT_PID.store(fp, Ordering::Relaxed);
            return Some(fp);
        }
    }
    let cached = LAST_NON_GEMINI_FRONT_PID.load(Ordering::Relaxed);
    (alive(cached) && Some(cached) != gemini_pid).then_some(cached)
}

fn is_gemini_frontmost() -> bool {
    let Some(gpid) = pid() else {
        return false;
    };
    if running_app().map(|a| a.isActive()).unwrap_or(false) {
        return true;
    }
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|a| a.processIdentifier() == gpid)
        .unwrap_or(false)
}

/// If Gemini.app stole foreground activation while backgrounded, immediately hand focus back
/// to `preferred_pid` (or the last recorded non-Gemini frontmost application).
pub fn restore_focus_if_gemini_active(preferred_pid: Option<i32>) -> bool {
    if !is_gemini_frontmost() {
        let _ = record_frontmost_non_gemini();
        return false;
    }
    let gemini_pid = pid();
    let target_pid = preferred_pid
        .filter(|&p| alive(p) && Some(p) != gemini_pid)
        .or_else(|| {
            let cached = LAST_NON_GEMINI_FRONT_PID.load(Ordering::Relaxed);
            (alive(cached) && Some(cached) != gemini_pid).then_some(cached)
        });
    let Some(tp) = target_pid else {
        return false;
    };
    let Some(prev_app) = NSRunningApplication::runningApplicationWithProcessIdentifier(tp) else {
        return false;
    };
    #[allow(deprecated)]
    let opts = NSApplicationActivationOptions::ActivateIgnoringOtherApps;
    prev_app.activateWithOptions(opts)
}

/// RAII guard that snapshots the user's active application before a sensitive background
/// operation and immediately restores focus if Gemini.app self-activates during the call.
pub struct FocusPreserver {
    enabled: bool,
    prev_pid: Option<i32>,
}

impl FocusPreserver {
    pub fn capture(enabled: bool) -> Self {
        let prev_pid = if enabled {
            record_frontmost_non_gemini()
        } else {
            None
        };
        Self { enabled, prev_pid }
    }

    pub fn restore_if_stolen(&self) {
        if self.enabled {
            let _ = restore_focus_if_gemini_active(self.prev_pid);
        }
    }
}

impl Drop for FocusPreserver {
    fn drop(&mut self) {
        self.restore_if_stolen();
    }
}

pub fn app_path() -> Option<PathBuf> {
    let default = PathBuf::from("/Applications/Gemini.app");
    if default.join("Contents/Info.plist").exists() {
        return Some(default);
    }
    let home = crate::types::home_dir().join("Applications/Gemini.app");
    if home.join("Contents/Info.plist").exists() {
        return Some(home);
    }
    // Fall back to Spotlight.
    let out = Command::new("/usr/bin/mdfind")
        .arg(format!("kMDItemCFBundleIdentifier == '{BUNDLE_ID}'"))
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(PathBuf::from)
        .find(|p| p.extension().map(|e| e == "app").unwrap_or(false) && p.join("Contents/Info.plist").exists())
}

pub fn version(app: &Path) -> Option<String> {
    let v = plist::Value::from_file(app.join("Contents/Info.plist")).ok()?;
    v.as_dictionary()?.get("CFBundleShortVersionString")?.as_string().map(str::to_string)
}

fn executable(app: &Path) -> PathBuf {
    let name = plist::Value::from_file(app.join("Contents/Info.plist"))
        .ok()
        .and_then(|v| v.as_dictionary()?.get("CFBundleExecutable")?.as_string().map(str::to_string))
        .unwrap_or_else(|| "Gemini".into());
    app.join("Contents/MacOS").join(name)
}

fn pid_path(pid: i32) -> Option<String> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    String::from_utf8(buf).ok()
}

fn alive(pid: i32) -> bool {
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

fn scan(exe: &Path) -> Option<i32> {
    let want = exe.to_string_lossy();
    let mut pids = vec![0i32; 8192];
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr() as *mut libc::c_void, (pids.len() * 4) as i32) };
    if n <= 0 {
        return None;
    }
    pids.truncate(n as usize);
    pids.into_iter().filter(|p| *p > 0).find(|p| pid_path(*p).as_deref() == Some(&*want))
}

/// PID of the running Gemini main process.
pub fn pid() -> Option<i32> {
    let app = app_path()?;
    let exe = executable(&app);
    let last = LAST_PID.load(Ordering::Relaxed);
    if alive(last) && pid_path(last).map(|p| Path::new(&p) == exe).unwrap_or(false) {
        return Some(last);
    }
    let found = scan(&exe);
    LAST_PID.store(found.unwrap_or(0), Ordering::Relaxed);
    found
}

pub fn is_running() -> bool {
    pid().is_some()
}

fn running_app() -> Option<objc2::rc::Retained<NSRunningApplication>> {
    NSRunningApplication::runningApplicationWithProcessIdentifier(pid()?)
}

pub fn is_hidden() -> bool {
    pid().and_then(|p| El::app(p).bool_attr("AXHidden")).unwrap_or(false)
}

pub fn hide() -> bool {
    match pid() {
        Some(p) => El::app(p).set_bool("AXHidden", true).is_ok() || running_app().map(|a| a.hide()).unwrap_or(false),
        None => false,
    }
}

pub fn unhide_and_activate() -> bool {
    let Some(p) = pid() else { return false };
    let _ = El::app(p).set_bool("AXHidden", false);
    match running_app() {
        Some(a) => {
            a.unhide();
            a.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows)
        }
        None => false,
    }
}

/// Launch Gemini in the background without activating it (`open -g -j`).
pub fn launch_hidden() -> Result<(), String> {
    let st = Command::new("/usr/bin/open")
        .args(["-g", "-j", "-b", BUNDLE_ID])
        .status()
        .map_err(|e| format!("无法启动 Gemini：{e}"))?;
    if !st.success() {
        return Err(format!("open 启动 Gemini 失败（{st}）"));
    }
    Ok(())
}

pub fn open_url_background(url: &str) -> Result<(), String> {
    let focus = FocusPreserver::capture(true);
    let st = Command::new("/usr/bin/open")
        .args(["-g", url])
        .status()
        .map_err(|e| format!("open 失败：{e}"))?;
    focus.restore_if_stolen();
    if st.success() {
        Ok(())
    } else {
        Err(format!("open {url} 失败"))
    }
}

/// Quit Gemini politely; force it after `grace`.
pub fn quit(grace: Duration) -> bool {
    let Some(p) = pid() else { return true };
    match running_app() {
        Some(a) => {
            a.terminate();
        }
        None => unsafe {
            libc::kill(p, libc::SIGTERM);
        },
    }
    let start = Instant::now();
    while start.elapsed() < grace {
        if !alive(p) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    match running_app() {
        Some(a) => {
            a.forceTerminate();
        }
        None => unsafe {
            libc::kill(p, libc::SIGKILL);
        },
    }
    std::thread::sleep(Duration::from_millis(500));
    !alive(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_process_path_resolves() {
        let me = std::process::id() as i32;
        assert!(alive(me));
        assert!(pid_path(me).is_some());
    }
}
