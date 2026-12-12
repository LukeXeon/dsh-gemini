//! Gemini.app process control: locate, launch hidden, hide/unhide, quit.
//!
//! Process discovery uses libproc (executable path) instead of NSRunningApplication's lists,
//! which are only refreshed on the main run loop and go stale on the driver thread.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{define_class, msg_send, sel, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use objc2_core_foundation::{CFBoolean, CFString, CFType};
use objc2_core_graphics::{
    CGDisplayBounds, CGGetActiveDisplayList, CGMainDisplayID, CGSessionCopyCurrentDictionary,
};
use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
use parking_lot::Mutex;

use super::ax::El;
use super::virtual_display::VirtualDisplayHandle;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenSessionState {
    Active,
    Locked,
    DetachedFromConsole,
}

/// Inspects the macOS WindowServer GUI session via `CGSessionCopyCurrentDictionary()`.
/// When the screen is locked or detached from the console, macOS degrades Accessibility IPC
/// so AX queries silently return empty or stale UI trees.
pub fn screen_session_state() -> ScreenSessionState {
    let Some(dict) = CGSessionCopyCurrentDictionary() else {
        return ScreenSessionState::DetachedFromConsole;
    };
    let lookup_bool = |key: &str| -> Option<bool> {
        let k = CFString::from_str(key);
        let raw = unsafe { dict.value(std::ptr::from_ref(&*k).cast()) };
        if raw.is_null() {
            return None;
        }
        let cf_type = unsafe { &*raw.cast::<CFType>() };
        cf_type.downcast_ref::<CFBoolean>().map(|b| b.value())
    };
    if lookup_bool("CGSSessionScreenIsLocked").unwrap_or(false) {
        return ScreenSessionState::Locked;
    }
    if !lookup_bool("kCGSessionOnConsoleKey").unwrap_or(true) {
        return ScreenSessionState::DetachedFromConsole;
    }
    ScreenSessionState::Active
}

/// Bottom-right 1px corner across all active displays (in global AX screen coordinates).
/// Placing a window's top-left here leaves at most a 1px corner inside the screen edge.
pub fn offscreen_corner() -> (f64, f64) {
    let virtual_id = BACKGROUND_PARK_CTX
        .lock()
        .as_ref()
        .and_then(|(vd, _)| vd.display_id());
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let ok = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) }
        == objc2_core_graphics::CGError::Success
        && count > 0;
    let displays: &[u32] = if ok {
        &ids[..count as usize]
    } else {
        &[CGMainDisplayID()]
    };
    let mut best: Option<(f64, f64)> = None;
    for &d in displays {
        if Some(d) == virtual_id {
            continue;
        }
        let b = CGDisplayBounds(d);
        if b.size.width <= 0.0 || b.size.height <= 0.0 {
            continue;
        }
        let corner = (
            (b.origin.x + b.size.width - 1.0).round(),
            (b.origin.y + b.size.height - 1.0).round(),
        );
        best = match best {
            None => Some(corner),
            Some(cur) if corner.0 > cur.0 || (corner.0 == cur.0 && corner.1 > cur.1) => {
                Some(corner)
            }
            Some(cur) => Some(cur),
        };
    }
    best.unwrap_or((1439.0, 899.0))
}

pub(super) fn is_near_corner(pos: (f64, f64), corner: (f64, f64)) -> bool {
    (pos.0 - corner.0).abs() <= 48.0 && (pos.1 - corner.1).abs() <= 48.0
}

/// True if `pt` lies inside the bounds of any currently active non-virtual display
/// (with a small margin so a window's title bar stays reachable on screen).
fn is_on_active_physical_display(pt: (f64, f64), virtual_id: Option<u32>) -> bool {
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let ok = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) }
        == objc2_core_graphics::CGError::Success
        && count > 0;
    let displays: &[u32] = if ok {
        &ids[..count as usize]
    } else {
        &[CGMainDisplayID()]
    };
    for &d in displays {
        if Some(d) == virtual_id {
            continue;
        }
        let b = CGDisplayBounds(d);
        if b.size.width <= 0.0 || b.size.height <= 0.0 {
            continue;
        }
        if pt.0 >= b.origin.x - 40.0
            && pt.0 <= b.origin.x + b.size.width - 80.0
            && pt.1 >= b.origin.y - 20.0
            && pt.1 <= b.origin.y + b.size.height - 80.0
        {
            return true;
        }
    }
    false
}

pub fn is_auxiliary_window_node(n: &super::ax::Node) -> bool {
    let t = n.title.trim();
    let tl = t.to_ascii_lowercase();
    let idl = n.id.trim().to_ascii_lowercase();
    tl == "settings"
        || tl == "usage limits"
        || tl.contains("mini chat")
        || tl.contains("minichat")
        || tl == "gemini onboarding"
        || tl == "gemini installer"
        || matches!(
            t,
            "设置"
                | "設定"
                | "用量限额"
                | "用量限制"
                | "Gemini 设置"
                | "Gemini 設定"
                | "Gemini 新用户引导"
                | "Gemini 的声音"
        )
        || t.contains("迷你对话")
        || t.contains("迷你對話")
        || idl.contains("settings")
        || idl.contains("minichat")
}

fn is_settings_window_node(n: &super::ax::Node) -> bool {
    let t = n.title.trim();
    let tl = t.to_ascii_lowercase();
    let idl = n.id.to_ascii_lowercase();
    tl == "settings"
        || tl == "usage limits"
        || matches!(
            t,
            "设置" | "設定" | "用量限额" | "用量限制" | "Gemini 设置" | "Gemini 設定"
        )
        || idl.contains("settings")
}

pub fn is_canonical_omnichat_title(title: &str) -> bool {
    let t = title.trim();
    t == "Gemini" || t.starts_with("Gemini - ") || t.starts_with("Gemini — ")
}

pub(super) fn looks_like_settings_tree(win: &El) -> bool {
    let mut budget = 80;
    let shallow = win.tree(5, &mut budget, &|_| false);
    shallow
        .find(&|sn| {
            sn.id == super::ui::ids::SETTINGS_SIDEBAR_LIST
                || sn.id == super::ui::ids::SETTINGS_SEARCH_FIELD
                || sn.id == super::ui::ids::USAGE_LIMITS_NAV
        })
        .is_some()
}

fn primary_window_from_list(wins: &[El]) -> Option<El> {
    let mut prefix_fallback = None;
    let mut untitled_candidates = Vec::new();
    for w in wins {
        let n = w.node();
        if n.subrole != "AXStandardWindow" || is_auxiliary_window_node(&n) {
            continue;
        }
        if is_canonical_omnichat_title(&n.title) {
            return Some(w.clone());
        }
        if prefix_fallback.is_none() && n.title.trim().starts_with("Gemini") {
            prefix_fallback = Some(w.clone());
            continue;
        }
        untitled_candidates.push(w.clone());
    }
    if prefix_fallback.is_some() {
        return prefix_fallback;
    }
    untitled_candidates
        .into_iter()
        .find(|w| !looks_like_settings_tree(w))
}

pub fn primary_window_for_app(app: &El) -> Option<El> {
    let wins = app.windows();
    primary_window_from_list(&wins)
}

pub(super) fn primary_window(pid: i32) -> Option<El> {
    primary_window_for_app(&El::app(pid))
}

pub(super) fn maybe_save_physical_window_pos(
    saved_pos: &Mutex<Option<(f64, f64)>>,
    cur: (f64, f64),
    vbounds: Option<super::virtual_display::DisplayRect>,
    corner: (f64, f64),
) {
    let on_vdisp = vbounds
        .map(|b| b.contains_point(cur.0, cur.1))
        .unwrap_or(false);
    if on_vdisp || is_near_corner(cur, corner) {
        return;
    }
    let mut slot = saved_pos.lock();
    // Only record the user's physical window position when none is currently saved (initial hide
    // or right after `restore_to_primary_display` took `saved_pos`), so transient main-display
    // jumps triggered by Gemini's internal `makeKeyAndOrderFront` never overwrite `saved_pos`.
    if slot.is_none() {
        *slot = Some(cur);
    }
}

pub(super) static PARK_LOCK: Mutex<()> = Mutex::new(());
type SavedPosSlot = Arc<Mutex<Option<(f64, f64)>>>;
pub(super) static BACKGROUND_PARK_CTX: Mutex<Option<(VirtualDisplayHandle, SavedPosSlot)>> =
    Mutex::new(None);

pub fn set_background_park_context(vdisp: VirtualDisplayHandle, saved_pos: SavedPosSlot) {
    *BACKGROUND_PARK_CTX.lock() = Some((vdisp, saved_pos));
}

/// Move Gemini's main window (and any auxiliary windows) onto the virtual display, keeping the
/// window visible so SwiftUI rendering, AXShowMenu context menus, and confirmation dialogs all
/// work natively without ever touching the user's physical displays.
pub fn park_on_virtual_display(
    vdisp: &VirtualDisplayHandle,
    saved_pos: &Mutex<Option<(f64, f64)>>,
) -> bool {
    let _park_guard = PARK_LOCK.lock();
    let focus = FocusPreserver::capture_focus_only(is_background_guard_active());
    vdisp.ensure_cursor_safe();
    let Some(bounds) = vdisp.bounds() else {
        return false;
    };
    let Some(p) = pid() else {
        return false;
    };
    let was_frontmost = super::skylight::frontmost_pid() == Some(p);
    let app_el = El::app(p);
    let corner = offscreen_corner();

    let place_windows = || -> bool {
        let wins = app_el.windows();
        let main_w = primary_window_from_list(&wins);
        // Keep every auxiliary standard/floating window (e.g. SettingsWindow on any tab,
        // MinichatWindow, Onboarding/Login windows) parked on the virtual display too.
        for aux in wins {
            if main_w.as_ref() == Some(&aux) {
                continue;
            }
            let subrole = aux.str_attr("AXSubrole").unwrap_or_default();
            if subrole == "AXStandardWindow"
                || (!is_menu_interaction_in_flight() && subrole == "AXFloatingWindow")
            {
                park_auxiliary_window(&aux, Some(vdisp));
            }
        }

        let Some(w) = main_w else {
            return false;
        };
        let cur_pos = w.point_attr("AXPosition");
        let cur_size = w.size_attr("AXSize");
        if let Some(cur) = cur_pos {
            maybe_save_physical_window_pos(saved_pos, cur, Some(bounds), corner);
        }
        let already_parked = cur_pos
            .map(|(cx, cy)| bounds.contains_point(cx, cy))
            .unwrap_or(false)
            && cur_size
                .map(|(cw, ch)| cw >= 800.0 && cw <= bounds.w && ch >= 600.0 && ch <= bounds.h)
                .unwrap_or(false);
        if already_parked {
            return true;
        }
        if let Some((tx, ty, tw, th)) = vdisp.target_window_frame(cur_size) {
            let needs_move = cur_pos
                .map(|(cx, cy)| (cx - tx).abs() > 2.0 || (cy - ty).abs() > 2.0)
                .unwrap_or(true);
            // Move onto the virtual display BEFORE resizing so no intermediate resized frame is
            // ever composited on the user's primary display.
            if needs_move {
                let _ = w.set_point("AXPosition", tx, ty);
            }
            let needs_resize = cur_size
                .map(|(cw, ch)| (cw - tw).abs() > 2.0 || (ch - th).abs() > 2.0)
                .unwrap_or(true);
            if needs_resize {
                let _ = w.set_size("AXSize", tw, th);
                let _ = w.set_point("AXPosition", tx, ty);
            }
            return true;
        }
        false
    };

    // Move windows onto the virtual display BEFORE unhiding whenever possible so unhiding never
    // flashes or orders Gemini on the user's primary physical screen.
    let mut placed = place_windows();
    if placed && !is_on_virtual_display(vdisp) {
        std::thread::sleep(Duration::from_millis(40));
        placed = place_windows() || placed;
    }

    // Only unhide when Gemini is actually hidden according to live AX IPC — never rely solely on
    // `NSRunningApplication::isHidden()`, which is cached on the main run loop and goes stale on
    // background threads (causing redundant `unhide()` calls that reorder windows and disturb focus).
    let was_hidden = app_el.bool_attr("AXHidden") == Some(true);
    if was_hidden {
        let _ = app_el.set_bool("AXHidden", false);
        if app_el.bool_attr("AXHidden") != Some(false) {
            if let Some(a) = running_app() {
                a.unhide();
            }
        }
        placed = place_windows() || placed;
        focus.restore_settled(Duration::from_millis(60));
    } else if was_frontmost {
        if super::skylight::frontmost_pid() == Some(p) {
            let _ = force_restore_focus(None);
        }
        focus.restore_settled(Duration::from_millis(60));
    }
    placed
}

/// Move an auxiliary window (such as Gemini's `SettingsWindow`) onto the virtual display
/// (or offscreen when the virtual display is unavailable) without disturbing `saved_pos`.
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

/// Returns true if Gemini's main window (and every auxiliary standard window) is currently
/// positioned inside the virtual display.
///
/// Uses SkyLight read-only WindowServer inspection first (zero AX IPC to Gemini's main thread),
/// falling back to AX window queries only if WindowServer reports no visible layer-0 windows.
pub fn is_on_virtual_display(vdisp: &VirtualDisplayHandle) -> bool {
    let Some(bounds) = vdisp.bounds() else {
        return false;
    };
    let Some(p) = pid() else {
        return false;
    };

    // Fast path: pure WindowServer read-only bounds & visibility check (zero AX IPC).
    let visible_sls: Vec<_> = super::skylight::process_layer0_windows(p)
        .into_iter()
        .filter(|w| w.ordered_in && w.w >= 200.0 && w.h >= 200.0)
        .collect();
    if !visible_sls.is_empty() {
        return visible_sls.iter().all(|w| bounds.contains_point(w.x, w.y));
    }

    let app_el = El::app(p);
    let Some(main_w) = primary_window_for_app(&app_el) else {
        return false;
    };
    let main_ok = main_w
        .point_attr("AXPosition")
        .map(|(x, y)| bounds.contains_point(x, y))
        .unwrap_or(false);
    if !main_ok {
        return false;
    }
    for aux in app_el.windows() {
        if aux == main_w {
            continue;
        }
        if aux.str_attr("AXSubrole").as_deref() == Some("AXStandardWindow") {
            let aux_ok = aux
                .point_attr("AXPosition")
                .map(|(x, y)| bounds.contains_point(x, y))
                .unwrap_or(true);
            if !aux_ok {
                return false;
            }
        }
    }
    true
}

/// Restore Gemini's main window (or sign-in window) from the virtual display or 1px corner back to
/// the user's primary physical display.
pub fn restore_to_primary_display(
    vdisp: Option<&VirtualDisplayHandle>,
    saved_pos: &Mutex<Option<(f64, f64)>>,
) {
    let Some(p) = pid() else { return };
    let app_el = El::app(p);
    let find_win = || {
        primary_window_for_app(&app_el).or_else(|| {
            app_el
                .windows()
                .into_iter()
                .find(|win| win.str_attr("AXSubrole").as_deref() == Some("AXStandardWindow"))
        })
    };
    let mut win_opt = find_win();
    if win_opt.is_none() && reopen_main_window().is_ok() {
        let deadline = Instant::now() + Duration::from_millis(600);
        while Instant::now() < deadline {
            win_opt = find_win();
            if win_opt.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let Some(w) = win_opt else {
        return;
    };
    if w.bool_attr("AXMinimized") == Some(true) {
        let _ = w.set_bool("AXMinimized", false);
    }
    let corner = offscreen_corner();
    let vbounds = vdisp.and_then(|v| v.bounds());
    let virtual_id = vdisp.and_then(|v| v.display_id());
    let cur = w.point_attr("AXPosition");
    let is_parked = |pt: (f64, f64)| {
        is_near_corner(pt, corner)
            || vbounds
                .map(|b| b.contains_point(pt.0, pt.1))
                .unwrap_or(false)
    };
    let target = saved_pos
        .lock()
        .take()
        .filter(|pos| !is_parked(*pos) && is_on_active_physical_display(*pos, virtual_id));
    if let Some((x, y)) = target {
        let _ = w.set_point("AXPosition", x, y);
    } else if cur
        .map(|pt| is_parked(pt) || !is_on_active_physical_display(pt, virtual_id))
        .unwrap_or(true)
    {
        let main = CGDisplayBounds(CGMainDisplayID());
        let fx = (main.origin.x + 120.0).round();
        let fy = (main.origin.y + 80.0).round();
        let _ = w.set_point("AXPosition", fx, fy);
    }
    let _ = w.set_bool("AXMain", true);
    let _ = w.perform("AXRaise");
}

/// Fast single-pass path to show Gemini's main window on the primary physical display and activate
/// it. Enumerates `app_el.windows()` once to close any parked `SettingsWindow`, locate the main
/// window, restore its position, unhide/unminimize/raise it, and promote it via SkyLight.
pub fn show_and_activate_main_window(
    vdisp: Option<&VirtualDisplayHandle>,
    saved_pos: &Mutex<Option<(f64, f64)>>,
) -> bool {
    let Some(p) = pid() else { return false };
    let app_el = El::app(p);
    if app_el.bool_attr("AXHidden") == Some(true) {
        let _ = app_el.set_bool("AXHidden", false);
        if app_el.bool_attr("AXHidden") != Some(false) {
            if let Some(a) = running_app() {
                a.unhide();
            }
        }
    }

    let inspect_windows = || -> (Option<El>, Vec<El>) {
        let wins = app_el.windows();
        let mut main_w = None;
        let mut prefix_fallback = None;
        let mut standard_fallback = None;
        let mut settings_wins = Vec::new();

        for w in wins {
            let n = w.node();
            if n.subrole != "AXStandardWindow" {
                continue;
            }
            if is_settings_window_node(&n) {
                settings_wins.push(w);
                continue;
            }
            if is_auxiliary_window_node(&n) {
                if standard_fallback.is_none() {
                    standard_fallback = Some(w);
                }
                continue;
            }
            if main_w.is_none() && is_canonical_omnichat_title(&n.title) {
                main_w = Some(w);
            } else if prefix_fallback.is_none() && n.title.trim().starts_with("Gemini") {
                prefix_fallback = Some(w);
            } else if standard_fallback.is_none() {
                standard_fallback = Some(w);
            }
        }
        let chosen = main_w.or(prefix_fallback).or(standard_fallback);
        (chosen, settings_wins)
    };

    let (mut win_opt, settings_wins) = inspect_windows();
    for sw in settings_wins {
        if let Some(close_btn) = sw.el_attr("AXCloseButton") {
            let _ = close_btn.press();
        }
    }

    if win_opt.is_none() && reopen_main_window().is_ok() {
        let deadline = Instant::now() + Duration::from_millis(600);
        while Instant::now() < deadline {
            let (w, _) = inspect_windows();
            if w.is_some() {
                win_opt = w;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    let mut wid = None;
    if let Some(w) = win_opt {
        if w.bool_attr("AXMinimized") == Some(true) {
            let _ = w.set_bool("AXMinimized", false);
        }
        let corner = offscreen_corner();
        let vbounds = vdisp.and_then(|v| v.bounds());
        let virtual_id = vdisp.and_then(|v| v.display_id());
        let cur = w.point_attr("AXPosition");
        let is_parked = |pt: (f64, f64)| {
            is_near_corner(pt, corner)
                || vbounds
                    .map(|b| b.contains_point(pt.0, pt.1))
                    .unwrap_or(false)
        };
        let target = saved_pos
            .lock()
            .take()
            .filter(|pos| !is_parked(*pos) && is_on_active_physical_display(*pos, virtual_id));
        if let Some((x, y)) = target {
            let _ = w.set_point("AXPosition", x, y);
        } else if cur
            .map(|pt| is_parked(pt) || !is_on_active_physical_display(pt, virtual_id))
            .unwrap_or(true)
        {
            let main = CGDisplayBounds(CGMainDisplayID());
            let fx = (main.origin.x + 120.0).round();
            let fy = (main.origin.y + 80.0).round();
            let _ = w.set_point("AXPosition", fx, fy);
        }
        let _ = w.set_bool("AXMain", true);
        let _ = w.perform("AXRaise");
        wid = w.window_id();
    }

    if wid.is_none() {
        wid = super::skylight::process_layer0_windows(p)
            .into_iter()
            .filter(|w| w.w >= 200.0 && w.h >= 200.0)
            .max_by(|a, b| {
                (a.w * a.h)
                    .partial_cmp(&(b.w * b.h))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .map(|w| w.wid);
    }

    if super::skylight::activate_window_or_process(p, wid) {
        return true;
    }
    running_app()
        .map(|a| a.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows))
        .unwrap_or(false)
}

/// Move Gemini's main window to the bottom-right 1px corner (remembering its prior position)
/// and hide the app so even a momentary OS/app unhide won't flash the window across the screen.
pub fn park_and_hide(saved_pos: &Mutex<Option<(f64, f64)>>) -> bool {
    if let Some(p) = pid() {
        if let Some(w) = primary_window(p) {
            let corner = offscreen_corner();
            if let Some(cur) = w.point_attr("AXPosition") {
                maybe_save_physical_window_pos(saved_pos, cur, None, corner);
            }
            let _ = w.set_point("AXPosition", corner.0, corner.1);
        }
    }
    hide()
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
        .find(|p| {
            p.extension().map(|e| e == "app").unwrap_or(false)
                && p.join("Contents/Info.plist").exists()
        })
}

pub fn version(app: &Path) -> Option<String> {
    let v = plist::Value::from_file(app.join("Contents/Info.plist")).ok()?;
    v.as_dictionary()?
        .get("CFBundleShortVersionString")?
        .as_string()
        .map(str::to_string)
}

pub(super) fn executable(app: &Path) -> PathBuf {
    let name = plist::Value::from_file(app.join("Contents/Info.plist"))
        .ok()
        .and_then(|v| {
            v.as_dictionary()?
                .get("CFBundleExecutable")?
                .as_string()
                .map(str::to_string)
        })
        .unwrap_or_else(|| "Gemini".into());
    app.join("Contents/MacOS").join(name)
}

pub(super) fn pid_path(pid: i32) -> Option<String> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n =
        unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    String::from_utf8(buf).ok()
}

pub(super) fn alive(pid: i32) -> bool {
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

pub(super) fn scan(exe: &Path) -> Option<i32> {
    let want = exe.to_string_lossy();
    let mut pids = vec![0i32; 8192];
    let n = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr() as *mut libc::c_void,
            (pids.len() * 4) as i32,
        )
    };
    if n <= 0 {
        return None;
    }
    pids.truncate(n as usize);
    pids.into_iter()
        .filter(|p| *p > 0)
        .find(|p| pid_path(*p).as_deref() == Some(&*want))
}

static CACHED_APP_EXE: Mutex<Option<(PathBuf, PathBuf)>> = Mutex::new(None);

fn resolve_and_cache_exe() -> Option<PathBuf> {
    let app = app_path()?;
    let exe = executable(&app);
    *CACHED_APP_EXE.lock() = Some((app, exe.clone()));
    Some(exe)
}

/// PID of the running Gemini main process.
pub fn pid() -> Option<i32> {
    let last = LAST_PID.load(Ordering::Relaxed);
    if alive(last) {
        let cached_exe = CACHED_APP_EXE.lock().as_ref().map(|(_, exe)| exe.clone());
        if cached_exe.is_some_and(|exe| pid_path(last).is_some_and(|p| Path::new(&p) == exe)) {
            return Some(last);
        }
    }
    let exe = resolve_and_cache_exe()?;
    if alive(last)
        && pid_path(last)
            .map(|p| Path::new(&p) == exe)
            .unwrap_or(false)
    {
        return Some(last);
    }
    let found = scan(&exe);
    LAST_PID.store(found.unwrap_or(0), Ordering::Relaxed);
    found
}

pub fn is_running() -> bool {
    pid().is_some()
}

pub(super) fn running_app() -> Option<objc2::rc::Retained<NSRunningApplication>> {
    NSRunningApplication::runningApplicationWithProcessIdentifier(pid()?)
}

pub fn is_hidden() -> bool {
    pid()
        .and_then(|p| El::app(p).bool_attr("AXHidden"))
        .unwrap_or(false)
}

pub fn hide() -> bool {
    match pid() {
        Some(p) => {
            El::app(p).set_bool("AXHidden", true).is_ok()
                || running_app().map(|a| a.hide()).unwrap_or(false)
        }
        None => false,
    }
}

/// Launch Gemini in the background without activating it (`open -g -j`).
pub fn launch_hidden() -> Result<(), String> {
    let focus = FocusPreserver::capture_guarded();
    let st = Command::new("/usr/bin/open")
        .args(["-g", "-j", "-b", BUNDLE_ID])
        .status()
        .map_err(|e| format!("无法启动 Gemini：{e}"))?;
    focus.restore_settled(Duration::from_millis(90));
    focus.restore_own_panel_if_displaced();
    if !st.success() {
        return Err(format!("open 启动 Gemini 失败（{st}）"));
    }
    Ok(())
}

/// Ask a running Gemini to reopen its main window (`open -g` sends the reopen Apple event).
/// Gemini keeps running after its last window closes, and it brings the new window forward,
/// so focus is restored the same way as for `open_url_background`.
pub fn reopen_main_window() -> Result<(), String> {
    let focus = FocusPreserver::capture_guarded();
    let st = Command::new("/usr/bin/open")
        .args(["-g", "-b", BUNDLE_ID])
        .status()
        .map_err(|e| format!("无法重新打开 Gemini 窗口：{e}"))?;
    focus.restore_settled(Duration::from_millis(180));
    if !st.success() {
        return Err(format!("open 重新打开 Gemini 窗口失败（{st}）"));
    }
    Ok(())
}

pub fn open_url_background(url: &str) -> Result<(), String> {
    let focus = FocusPreserver::capture_guarded();
    let st = Command::new("/usr/bin/open")
        .args(["-g", url])
        .status()
        .map_err(|e| format!("open 失败：{e}"))?;
    // `open -g googlegemini://...` dispatches an AppleEvent asynchronously to the running
    // Gemini.app process, whose URL handler calls `OmnichatWindow.makeKeyAndOrderFront` and can
    // relocate the window onto the mouse screen tens of milliseconds later.
    focus.restore_settled(Duration::from_millis(180));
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

mod focus;
pub use focus::*;

#[cfg(test)]
mod tests;
