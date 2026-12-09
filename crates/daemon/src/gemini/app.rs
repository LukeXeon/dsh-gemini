//! Gemini.app process control: locate, launch hidden, hide/unhide, quit.
//!
//! Process discovery uses libproc (executable path) instead of NSRunningApplication's lists,
//! which are only refreshed on the main run loop and go stale on the driver thread.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{define_class, msg_send, sel, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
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
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut u32,
        display_count: *mut u32,
    ) -> i32;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGSessionCopyCurrentDictionary() -> core_foundation::dictionary::CFDictionaryRef;
}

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
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::CFString;

    let dict_ref = unsafe { CGSessionCopyCurrentDictionary() };
    if dict_ref.is_null() {
        return ScreenSessionState::DetachedFromConsole;
    }
    let dict: CFDictionary<CFString, CFType> =
        unsafe { CFDictionary::wrap_under_create_rule(dict_ref) };
    let locked = dict
        .find(CFString::new("CGSSessionScreenIsLocked"))
        .and_then(|v| v.downcast::<CFBoolean>().map(bool::from))
        .unwrap_or(false);
    if locked {
        return ScreenSessionState::Locked;
    }
    let on_console = dict
        .find(CFString::new("kCGSessionOnConsoleKey"))
        .and_then(|v| v.downcast::<CFBoolean>().map(bool::from))
        .unwrap_or(true);
    if !on_console {
        return ScreenSessionState::DetachedFromConsole;
    }
    ScreenSessionState::Active
}

/// Bottom-right 1px corner across all active displays (in global AX screen coordinates).
/// Placing a window's top-left here leaves at most a 1px corner inside the screen edge.
pub fn offscreen_corner() -> (f64, f64) {
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let ok = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) } == 0
        && count > 0;
    let displays: &[u32] = if ok {
        &ids[..count as usize]
    } else {
        &[unsafe { CGMainDisplayID() }]
    };
    let mut best: Option<(f64, f64)> = None;
    for &d in displays {
        let b = unsafe { CGDisplayBounds(d) };
        if b.w <= 0.0 || b.h <= 0.0 {
            continue;
        }
        let corner = ((b.x + b.w - 1.0).round(), (b.y + b.h - 1.0).round());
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

fn is_near_corner(pos: (f64, f64), corner: (f64, f64)) -> bool {
    (pos.0 - corner.0).abs() <= 48.0 && (pos.1 - corner.1).abs() <= 48.0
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

pub fn is_canonical_omnichat_title(title: &str) -> bool {
    let t = title.trim();
    t == "Gemini" || t.starts_with("Gemini - ") || t.starts_with("Gemini — ")
}

fn looks_like_settings_tree(win: &El) -> bool {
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

pub fn primary_window_for_app(app: &El) -> Option<El> {
    let mut prefix_fallback = None;
    let mut untitled_candidates = Vec::new();
    for w in app.windows() {
        let n = w.node();
        if n.subrole != "AXStandardWindow" || is_auxiliary_window_node(&n) {
            continue;
        }
        if is_canonical_omnichat_title(&n.title) {
            return Some(w);
        }
        if prefix_fallback.is_none() && n.title.trim().starts_with("Gemini") {
            prefix_fallback = Some(w);
            continue;
        }
        untitled_candidates.push(w);
    }
    if prefix_fallback.is_some() {
        return prefix_fallback;
    }
    untitled_candidates
        .into_iter()
        .find(|w| !looks_like_settings_tree(w))
}

fn primary_window(pid: i32) -> Option<El> {
    primary_window_for_app(&El::app(pid))
}

fn maybe_save_physical_window_pos(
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

static PARK_LOCK: Mutex<()> = Mutex::new(());
type SavedPosSlot = Arc<Mutex<Option<(f64, f64)>>>;
static BACKGROUND_PARK_CTX: Mutex<Option<(VirtualDisplayHandle, SavedPosSlot)>> = Mutex::new(None);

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
    let app_el = El::app(p);
    let corner = offscreen_corner();

    let place_windows = || -> bool {
        let main_w = primary_window_for_app(&app_el);
        // Keep every auxiliary standard/floating window (e.g. SettingsWindow on any tab,
        // MinichatWindow, Onboarding/Login windows) parked on the virtual display too.
        for aux in app_el.windows() {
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
    }
    placed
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
    let Some(w) = primary_window_for_app(&app_el).or_else(|| {
        app_el
            .windows()
            .into_iter()
            .find(|win| win.str_attr("AXSubrole").as_deref() == Some("AXStandardWindow"))
    }) else {
        return;
    };
    let corner = offscreen_corner();
    let vbounds = vdisp.and_then(|v| v.bounds());
    let cur = w.point_attr("AXPosition");
    let is_parked = |pt: (f64, f64)| {
        is_near_corner(pt, corner)
            || vbounds
                .map(|b| b.contains_point(pt.0, pt.1))
                .unwrap_or(false)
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
                maybe_save_physical_window_pos(saved_pos, cur, None, corner);
            }
            let _ = w.set_point("AXPosition", corner.0, corner.1);
        }
    }
    hide()
}

pub const BUNDLE_ID: &str = "com.google.GeminiMacOS";

static LAST_PID: AtomicI32 = AtomicI32::new(0);
/// Packed `(pid: u32 << 32) | (wid: u32)` of the user's last non-Gemini foreground target,
/// ensuring PID and `CGWindowID` are always updated and read atomically as a single pair.
static LAST_NON_GEMINI_FRONT_TARGET: AtomicU64 = AtomicU64::new(0);
static BACKGROUND_GUARD_ACTIVE: AtomicBool = AtomicBool::new(false);
static OWN_PANEL_VISIBLE: AtomicBool = AtomicBool::new(false);
static MENU_INTERACTION_DEPTH: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FocusTarget {
    pub pid: i32,
    pub wid: Option<u32>,
}

fn pack_focus_target(pid: i32, wid: Option<u32>) -> u64 {
    if pid <= 0 {
        return 0;
    }
    ((pid as u32 as u64) << 32) | (wid.unwrap_or(0) as u64)
}

fn unpack_focus_target(packed: u64) -> Option<FocusTarget> {
    let pid = (packed >> 32) as i32;
    if pid <= 0 {
        return None;
    }
    let raw_wid = (packed & 0xffff_ffff) as u32;
    Some(FocusTarget {
        pid,
        wid: (raw_wid != 0).then_some(raw_wid),
    })
}

fn store_front_target(pid: i32, wid: Option<u32>) {
    if pid <= 0 {
        return;
    }
    LAST_NON_GEMINI_FRONT_TARGET.store(pack_focus_target(pid, wid), Ordering::Release);
}

fn load_front_target() -> Option<FocusTarget> {
    unpack_focus_target(LAST_NON_GEMINI_FRONT_TARGET.load(Ordering::Acquire))
}

fn is_eligible_front_pid(
    candidate_pid: i32,
    gemini_pid: Option<i32>,
    own_pid: i32,
    own_panel_visible: bool,
) -> bool {
    candidate_pid > 0
        && Some(candidate_pid) != gemini_pid
        && (candidate_pid != own_pid || own_panel_visible)
}

thread_local! {
    static WORKSPACE_FOCUS_OBSERVER: RefCell<Option<Retained<WorkspaceFocusObserver>>> =
        const { RefCell::new(None) };
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DshGeminiWorkspaceFocusObserver"]
    struct WorkspaceFocusObserver;

    unsafe impl NSObjectProtocol for WorkspaceFocusObserver {}

    impl WorkspaceFocusObserver {
        #[unsafe(method(workspaceDidActivateApp:))]
        fn workspace_did_activate_app(&self, notification: Option<&AnyObject>) {
            let Some(notif) = notification else {
                return;
            };
            let info: Option<Retained<AnyObject>> = unsafe { msg_send![notif, userInfo] };
            let Some(info) = info else {
                return;
            };
            let key = NSString::from_str("NSWorkspaceApplicationKey");
            let app_obj: Option<Retained<NSRunningApplication>> =
                unsafe { msg_send![&info, objectForKey: &*key] };
            let Some(app_obj) = app_obj else {
                return;
            };
            let activated_pid = app_obj.processIdentifier();
            if activated_pid <= 0 {
                return;
            }
            let is_gemini = app_obj
                .bundleIdentifier()
                .map(|b| b.to_string() == BUNDLE_ID)
                .unwrap_or(false)
                || Some(activated_pid) == pid();

            if is_gemini {
                LAST_PID.store(activated_pid, Ordering::Release);
                if is_background_guard_active() && !is_menu_interaction_in_flight() {
                    let _ = force_restore_focus(None);
                }
            } else if is_eligible_front_pid(
                activated_pid,
                None,
                std::process::id() as i32,
                is_own_panel_visible(),
            ) {
                let preserved_wid = load_front_target()
                    .filter(|t| t.pid == activated_pid)
                    .and_then(|t| t.wid);
                store_front_target(activated_pid, preserved_wid);
            }
        }

        #[unsafe(method(workspaceActiveSpaceDidChange:))]
        fn workspace_active_space_did_change(&self, _notification: Option<&AnyObject>) {
            if is_background_guard_active() && !is_menu_interaction_in_flight() {
                let _ = restore_focus_if_gemini_active(None);
            } else {
                let _ = record_frontmost_non_gemini_target();
            }
        }

        #[unsafe(method(workspaceDidWake:))]
        fn workspace_did_wake(&self, _notification: Option<&AnyObject>) {
            on_display_topology_or_wake();
        }
    }
);

impl WorkspaceFocusObserver {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        unsafe { msg_send![mtm.alloc::<Self>(), init] }
    }
}

/// Re-assert cursor-safe virtual display topology and Gemini window parking after a display
/// hot-plug/reconfiguration or system/screen wake event.
pub fn on_display_topology_or_wake() {
    if !is_background_guard_active() || is_menu_interaction_in_flight() {
        return;
    }
    if let Some((vd, _)) = BACKGROUND_PARK_CTX.lock().clone() {
        vd.ensure_cursor_safe();
    }
    let _ = enforce_background_isolation_target(None);
}

/// Low-latency WindowServer notification handler (`SLSRegisterConnectionNotifyProc`) firing
/// directly on SkyLight's event thread for frontmost-app (`1508`) and Space-change (`1401`)
/// events without waiting for the AppKit main run loop.
fn on_window_server_notify(event: u32) {
    if event != super::skylight::K_CGS_EVENT_FRONTMOST_APP_CHANGED
        && event != super::skylight::K_CGS_EVENT_SPACE_CHANGED
    {
        return;
    }
    let Some(front_pid) = super::skylight::frontmost_pid() else {
        return;
    };
    let gemini_pid = pid();
    if Some(front_pid) == gemini_pid {
        if is_background_guard_active() && !is_menu_interaction_in_flight() {
            let _ = force_restore_focus(None);
        }
    } else if is_eligible_front_pid(
        front_pid,
        gemini_pid,
        std::process::id() as i32,
        is_own_panel_visible(),
    ) {
        let preserved_wid = load_front_target()
            .filter(|t| t.pid == front_pid)
            .and_then(|t| t.wid);
        store_front_target(front_pid, preserved_wid);
    }
}

/// Install a persistent main-thread `NSWorkspaceDidActivateApplicationNotification` +
/// `NSWorkspaceActiveSpaceDidChangeNotification` observer alongside a SkyLight WindowServer
/// notification hook so `LAST_NON_GEMINI_FRONT_TARGET` updates with zero lag whenever the user
/// switches apps or Spaces, and any accidental foreground activation of `Gemini.app` (even during
/// cold launch before `AXObserver` attaches) is immediately bounced back to the user's active window.
pub fn install_workspace_focus_tracker() {
    let Some(mtm) = MainThreadMarker::new() else {
        log::warn!("install_workspace_focus_tracker must be called on the macOS main thread");
        return;
    };
    let _ = record_frontmost_non_gemini();
    let _ = super::skylight::register_window_server_observer(on_window_server_notify);
    WORKSPACE_FOCUS_OBSERVER.with(|slot| {
        if slot.borrow().is_some() {
            return;
        }
        let obs = WorkspaceFocusObserver::new(mtm);
        let ws = NSWorkspace::sharedWorkspace();
        let nc: Option<Retained<AnyObject>> = unsafe { msg_send![&ws, notificationCenter] };
        if let Some(nc) = nc {
            let activate_name = NSString::from_str("NSWorkspaceDidActivateApplicationNotification");
            let space_name = NSString::from_str("NSWorkspaceActiveSpaceDidChangeNotification");
            let wake_name = NSString::from_str("NSWorkspaceDidWakeNotification");
            let screens_wake_name = NSString::from_str("NSWorkspaceScreensDidWakeNotification");
            unsafe {
                let _: () = msg_send![
                    &nc,
                    addObserver: &*obs,
                    selector: sel!(workspaceDidActivateApp:),
                    name: Some(&*activate_name),
                    object: Option::<&AnyObject>::None
                ];
                let _: () = msg_send![
                    &nc,
                    addObserver: &*obs,
                    selector: sel!(workspaceActiveSpaceDidChange:),
                    name: Some(&*space_name),
                    object: Option::<&AnyObject>::None
                ];
                let _: () = msg_send![
                    &nc,
                    addObserver: &*obs,
                    selector: sel!(workspaceDidWake:),
                    name: Some(&*wake_name),
                    object: Option::<&AnyObject>::None
                ];
                let _: () = msg_send![
                    &nc,
                    addObserver: &*obs,
                    selector: sel!(workspaceDidWake:),
                    name: Some(&*screens_wake_name),
                    object: Option::<&AnyObject>::None
                ];
            }
            *slot.borrow_mut() = Some(obs);
        }
    });
}

pub fn set_background_guard_active(active: bool) {
    BACKGROUND_GUARD_ACTIVE.store(active, Ordering::Release);
    if active {
        let _ = record_frontmost_non_gemini();
    }
}

pub fn is_background_guard_active() -> bool {
    BACKGROUND_GUARD_ACTIVE.load(Ordering::Acquire)
}

pub fn set_own_panel_visible(visible: bool) {
    OWN_PANEL_VISIBLE.store(visible, Ordering::Release);
}

pub fn is_own_panel_visible() -> bool {
    OWN_PANEL_VISIBLE.load(Ordering::Acquire)
}

pub struct MenuInteractionGuard;

/// Temporarily suspend asynchronous `AppObserver` / `NSWorkspace` focus-yank callbacks while an
/// ephemeral context menu is open on the virtual display, so AppKit does not dismiss the menu
/// mid-click before `"Delete"` is pressed.
pub fn begin_menu_interaction() -> MenuInteractionGuard {
    MENU_INTERACTION_DEPTH.fetch_add(1, Ordering::AcqRel);
    MenuInteractionGuard
}

pub fn is_menu_interaction_in_flight() -> bool {
    MENU_INTERACTION_DEPTH.load(Ordering::Acquire) > 0
}

impl Drop for MenuInteractionGuard {
    fn drop(&mut self) {
        MENU_INTERACTION_DEPTH.fetch_sub(1, Ordering::AcqRel);
    }
}

fn resolve_restore_target_pid(
    preferred_pid: Option<i32>,
    cached_pid: i32,
    gemini_pid: Option<i32>,
    own_pid: i32,
    own_panel_visible: bool,
    is_alive: impl Fn(i32) -> bool,
) -> Option<i32> {
    let ok =
        |p: i32| is_eligible_front_pid(p, gemini_pid, own_pid, own_panel_visible) && is_alive(p);
    preferred_pid
        .filter(|&p| ok(p))
        .or_else(|| ok(cached_pid).then_some(cached_pid))
}

/// Sample the user's current frontmost application PID and focused `CGWindowID` when it is NOT
/// Gemini.app, updating `LAST_NON_GEMINI_FRONT_TARGET` so focus can be restored instantaneously
/// to the exact window if Gemini ever self-activates while parked on the virtual display.
pub fn record_frontmost_non_gemini_target() -> Option<FocusTarget> {
    let gemini_pid = pid();
    let own_pid = std::process::id() as i32;
    let panel_visible = is_own_panel_visible();
    let sls_front = super::skylight::frontmost_pid();
    // If WindowServer already confirms Gemini is frontmost, skip the AX round-trip and return
    // the last recorded eligible non-Gemini target immediately.
    if sls_front.is_some() && sls_front == gemini_pid {
        return load_front_target().filter(|t| {
            alive(t.pid) && is_eligible_front_pid(t.pid, gemini_pid, own_pid, panel_visible)
        });
    }
    // Query WindowServer/HIServices directly first so Accessory apps (Spotlight, Raycast) and
    // sub-millisecond app switches not yet pumped by main-thread NSWorkspace are captured accurately,
    // along with the exact focused `CGWindowID` for SkyLight single-window restoration.
    let live = super::ax::system_focused_target()
        .filter(|(fp, _)| is_eligible_front_pid(*fp, gemini_pid, own_pid, panel_visible))
        .map(|(fp, wid)| FocusTarget { pid: fp, wid })
        .or_else(|| {
            sls_front
                .or_else(|| {
                    NSWorkspace::sharedWorkspace()
                        .frontmostApplication()
                        .map(|a| a.processIdentifier())
                })
                .filter(|&fp| is_eligible_front_pid(fp, gemini_pid, own_pid, panel_visible))
                .map(|fp| {
                    let wid = load_front_target()
                        .filter(|t| t.pid == fp)
                        .and_then(|t| t.wid);
                    FocusTarget { pid: fp, wid }
                })
        });
    if let Some(target) = live {
        store_front_target(target.pid, target.wid);
        return Some(target);
    }
    load_front_target().filter(|t| {
        alive(t.pid) && is_eligible_front_pid(t.pid, gemini_pid, own_pid, panel_visible)
    })
}

pub fn record_frontmost_non_gemini() -> Option<i32> {
    record_frontmost_non_gemini_target().map(|t| t.pid)
}

pub fn is_gemini_frontmost() -> bool {
    let Some(gpid) = pid() else {
        return false;
    };
    // 1. Direct WindowServer PSN query (`_SLPSGetFrontProcess` + `GetProcessPID`): never blocks
    //    on Gemini's main thread and never lags behind AppKit caches.
    if let Some(fp) = super::skylight::frontmost_pid() {
        return fp == gpid;
    }
    // 2. Fallback to live Mach IPC queries against HIServices / Gemini's AXApplication.
    if super::ax::system_focused_pid() == Some(gpid) {
        return true;
    }
    if El::app(gpid).bool_attr("AXFrontmost") == Some(true) {
        return true;
    }
    // 3. Fallback to AppKit flags when AX is not yet trusted.
    if running_app().map(|a| a.isActive()).unwrap_or(false) {
        return true;
    }
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|a| a.processIdentifier() == gpid)
        .unwrap_or(false)
}

fn activate_focus_target(target: FocusTarget) -> bool {
    // 1. Prefer SkyLight `_SLPSSetFrontProcessWithOptions` + `SLPSPostEventRecordTo`:
    //    bypasses macOS 14+ Cooperative Activation throttling from background daemons and
    //    restores the exact `CGWindowID` as key window without raising unrelated windows.
    if super::skylight::activate_window_or_process(target.pid, target.wid) {
        return true;
    }
    // 2. Automatic fallback to AppKit when private symbols are unavailable or fail.
    let Some(prev_app) = NSRunningApplication::runningApplicationWithProcessIdentifier(target.pid)
    else {
        return false;
    };
    #[allow(deprecated)]
    let opts = NSApplicationActivationOptions::ActivateIgnoringOtherApps;
    prev_app.activateWithOptions(opts)
}

fn force_restore_focus_target(preferred: Option<FocusTarget>) -> bool {
    if is_menu_interaction_in_flight() {
        return false;
    }
    let gemini_pid = pid();
    let cached = load_front_target();
    let target_pid = resolve_restore_target_pid(
        preferred.map(|t| t.pid),
        cached.map(|t| t.pid).unwrap_or(0),
        gemini_pid,
        std::process::id() as i32,
        is_own_panel_visible(),
        alive,
    );
    let Some(tp) = target_pid else {
        return false;
    };
    let target_wid = preferred
        .filter(|t| t.pid == tp)
        .and_then(|t| t.wid)
        .or_else(|| cached.filter(|t| t.pid == tp).and_then(|t| t.wid));
    activate_focus_target(FocusTarget {
        pid: tp,
        wid: target_wid,
    })
}

/// Unconditionally hand foreground activation back to `preferred_pid` (or the last recorded
/// non-Gemini frontmost application). Used when an authoritative notification (`AXApplicationActivated`
/// or `NSWorkspaceDidActivateApplicationNotification`) already proved Gemini self-activated.
pub fn force_restore_focus(preferred_pid: Option<i32>) -> bool {
    force_restore_focus_target(preferred_pid.map(|pid| FocusTarget { pid, wid: None }))
}

fn restore_focus_target_if_gemini_active(preferred: Option<FocusTarget>) -> bool {
    if is_menu_interaction_in_flight() {
        return false;
    }
    if !is_gemini_frontmost() {
        let _ = record_frontmost_non_gemini_target();
        return false;
    }
    force_restore_focus_target(preferred)
}

/// If Gemini.app stole foreground activation while backgrounded, immediately hand focus back
/// to `preferred_pid` (or the last recorded non-Gemini frontmost application).
pub fn restore_focus_if_gemini_active(preferred_pid: Option<i32>) -> bool {
    restore_focus_target_if_gemini_active(preferred_pid.map(|pid| FocusTarget { pid, wid: None }))
}

/// Enforce both foreground focus restoration AND virtual-display window parking while background
/// isolation is active. Catches `OmnichatWindow.makeKeyAndOrderFront` self-relocations onto the
/// user's mouse screen even when `-g` suppressed app-level foreground activation.
fn enforce_background_isolation_target(preferred: Option<FocusTarget>) -> bool {
    if !is_background_guard_active() || is_menu_interaction_in_flight() {
        return false;
    }
    let mut acted = restore_focus_target_if_gemini_active(preferred);
    let ctx = BACKGROUND_PARK_CTX.lock().clone();
    if let Some((vd, saved_pos)) = ctx {
        if vd.is_active() {
            if !is_on_virtual_display(&vd) {
                park_on_virtual_display(&vd, &saved_pos);
                acted = true;
            }
        } else if !is_hidden() {
            park_and_hide(&saved_pos);
            acted = true;
        }
    }
    if acted {
        let _ = restore_focus_target_if_gemini_active(preferred);
    }
    acted
}

/// RAII guard that snapshots the user's active application and focused window before a sensitive
/// background operation and immediately restores focus (and virtual-display window parking) if
/// Gemini.app self-activates or relocates `OmnichatWindow` onto the mouse screen during the call.
pub struct FocusPreserver {
    enabled: bool,
    guard_windows: bool,
    prev_target: Option<FocusTarget>,
}

impl FocusPreserver {
    pub fn capture(enabled: bool) -> Self {
        let prev_target = if enabled {
            record_frontmost_non_gemini_target()
        } else {
            None
        };
        Self {
            enabled,
            guard_windows: true,
            prev_target,
        }
    }

    fn capture_focus_only(enabled: bool) -> Self {
        let prev_target = if enabled {
            record_frontmost_non_gemini_target()
        } else {
            None
        };
        Self {
            enabled,
            guard_windows: false,
            prev_target,
        }
    }

    /// Capture focus & window-parking protection only while background isolation is active.
    pub fn capture_guarded() -> Self {
        Self::capture(is_background_guard_active())
    }

    fn step_enforce(&self) -> bool {
        if !self.enabled {
            return false;
        }
        if self.guard_windows {
            enforce_background_isolation_target(self.prev_target)
        } else {
            restore_focus_target_if_gemini_active(self.prev_target)
        }
    }

    pub fn restore_if_stolen(&self) {
        let _ = self.step_enforce();
    }

    /// Poll briefly after an asynchronous cross-process operation (e.g. URL scheme open,
    /// `AXFocused` fallback, new window open, or virtual-display click) to catch delayed AppKit
    /// self-activation AND `OmnichatWindow.makeKeyAndOrderFront` mouse-screen jumps.
    pub fn restore_settled(&self, window: Duration) {
        if !self.enabled {
            return;
        }
        let start = Instant::now();
        let mut saw_intervention = false;
        let mut clean_streak = 0u8;
        loop {
            if self.step_enforce() {
                saw_intervention = true;
                clean_streak = 0;
            } else if saw_intervention {
                clean_streak = clean_streak.saturating_add(1);
                if clean_streak >= 2 {
                    return;
                }
            }
            if start.elapsed() >= window {
                if saw_intervention && clean_streak == 0 {
                    std::thread::sleep(Duration::from_millis(16));
                    let _ = self.step_enforce();
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(12));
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

fn executable(app: &Path) -> PathBuf {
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

fn pid_path(pid: i32) -> Option<String> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n =
        unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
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

/// PID of the running Gemini main process.
pub fn pid() -> Option<i32> {
    let app = app_path()?;
    let exe = executable(&app);
    let last = LAST_PID.load(Ordering::Relaxed);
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

fn running_app() -> Option<objc2::rc::Retained<NSRunningApplication>> {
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
    let focus = FocusPreserver::capture_guarded();
    let st = Command::new("/usr/bin/open")
        .args(["-g", "-j", "-b", BUNDLE_ID])
        .status()
        .map_err(|e| format!("无法启动 Gemini：{e}"))?;
    focus.restore_settled(Duration::from_millis(90));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_process_path_resolves() {
        let me = std::process::id() as i32;
        assert!(alive(me));
        assert!(pid_path(me).is_some());
    }

    #[test]
    fn restore_target_pid_prefers_live_non_gemini_and_falls_back_to_cached() {
        let is_alive = |p: i32| matches!(p, 101 | 202 | 500 | 999);
        // Valid preferred_pid wins over cached_pid.
        assert_eq!(
            resolve_restore_target_pid(Some(101), 202, Some(999), 500, false, is_alive),
            Some(101)
        );
        // Preferred PID equal to Gemini's PID is rejected; falls back to cached non-Gemini PID.
        assert_eq!(
            resolve_restore_target_pid(Some(999), 202, Some(999), 500, false, is_alive),
            Some(202)
        );
        // Hidden daemon own_pid is rejected; falls back to cached user app PID.
        assert_eq!(
            resolve_restore_target_pid(Some(500), 202, Some(999), 500, false, is_alive),
            Some(202)
        );
        // Visible daemon control panel own_pid is preserved.
        assert_eq!(
            resolve_restore_target_pid(Some(500), 202, Some(999), 500, true, is_alive),
            Some(500)
        );
        // Dead preferred PID falls back to live cached PID.
        assert_eq!(
            resolve_restore_target_pid(Some(404), 202, Some(999), 500, false, is_alive),
            Some(202)
        );
        // Neither valid -> None (never activates Gemini or dead PID).
        assert_eq!(
            resolve_restore_target_pid(Some(999), 999, Some(999), 500, false, is_alive),
            None
        );
        assert_eq!(
            resolve_restore_target_pid(None, 0, Some(999), 500, false, is_alive),
            None
        );
    }

    #[test]
    fn menu_interaction_guard_tracks_nested_scopes_cleanly() {
        assert!(!is_menu_interaction_in_flight());
        {
            let _g1 = begin_menu_interaction();
            assert!(is_menu_interaction_in_flight());
            {
                let _g2 = begin_menu_interaction();
                assert!(is_menu_interaction_in_flight());
            }
            assert!(is_menu_interaction_in_flight());
        }
        assert!(!is_menu_interaction_in_flight());
    }

    #[test]
    fn eligible_front_pid_excludes_hidden_daemon_and_gemini() {
        // Hidden daemon (own_pid = 500, own_panel_visible = false) is never recorded as target.
        assert!(!is_eligible_front_pid(500, Some(999), 500, false));
        // Visible control panel (own_panel_visible = true) IS preserved when focused by user.
        assert!(is_eligible_front_pid(500, Some(999), 500, true));
        // Gemini.app itself is never eligible.
        assert!(!is_eligible_front_pid(999, Some(999), 500, true));
        // Normal user app is always eligible.
        assert!(is_eligible_front_pid(321, Some(999), 500, false));
    }

    #[test]
    fn canonical_omnichat_and_auxiliary_window_classification_rejects_false_positives() {
        let mk = |title: &str, id: &str| super::super::ax::Node {
            role: "AXWindow".into(),
            subrole: "AXStandardWindow".into(),
            title: title.into(),
            id: id.into(),
            ..Default::default()
        };

        assert!(is_canonical_omnichat_title("Gemini"));
        assert!(is_canonical_omnichat_title("Gemini - 新对话"));
        assert!(!is_canonical_omnichat_title("Gemini 迷你对话"));
        assert!(!is_canonical_omnichat_title("Gemini 设置"));
        assert!(!is_canonical_omnichat_title("Gemini 的声音"));

        assert!(!is_auxiliary_window_node(&mk("Gemini", "")));
        assert!(!is_auxiliary_window_node(&mk("Gemini - 代码重构", "")));
        assert!(is_auxiliary_window_node(&mk("设置", "")));
        assert!(is_auxiliary_window_node(&mk("用量限额", "")));
        assert!(is_auxiliary_window_node(&mk("Gemini 迷你对话", "")));
        assert!(is_auxiliary_window_node(&mk("Gemini Mini Chat", "")));
        assert!(is_auxiliary_window_node(&mk("Gemini 设置", "")));
        assert!(is_auxiliary_window_node(&mk("Gemini 的声音", "")));
    }

    #[test]
    fn pack_and_unpack_focus_target_round_trips_pid_and_wid() {
        assert_eq!(unpack_focus_target(pack_focus_target(0, Some(99))), None);
        assert_eq!(unpack_focus_target(pack_focus_target(-1, Some(99))), None);
        assert_eq!(
            unpack_focus_target(pack_focus_target(1234, None)),
            Some(FocusTarget {
                pid: 1234,
                wid: None,
            })
        );
        assert_eq!(
            unpack_focus_target(pack_focus_target(1234, Some(0))),
            Some(FocusTarget {
                pid: 1234,
                wid: None,
            })
        );
        assert_eq!(
            unpack_focus_target(pack_focus_target(54321, Some(0xdead_beef))),
            Some(FocusTarget {
                pid: 54321,
                wid: Some(0xdead_beef),
            })
        );
    }

    #[test]
    fn saved_window_pos_locks_first_physical_coords_until_explicit_restore() {
        let saved = Mutex::new(None);
        let vbounds = Some(super::super::virtual_display::DisplayRect {
            x: 1512.0,
            y: 981.0,
            w: 1440.0,
            h: 900.0,
        });
        let corner = (2951.0, 1880.0);

        // Initial user main-screen position is captured.
        maybe_save_physical_window_pos(&saved, (240.0, 120.0), vbounds, corner);
        assert_eq!(*saved.lock(), Some((240.0, 120.0)));

        // Transient background `makeKeyAndOrderFront` jump to `(107, 191)` must NOT overwrite it.
        maybe_save_physical_window_pos(&saved, (107.0, 191.0), vbounds, corner);
        assert_eq!(*saved.lock(), Some((240.0, 120.0)));

        // Once explicitly shown (`take()`), the user's new position on next hide IS captured.
        let _ = saved.lock().take();
        maybe_save_physical_window_pos(&saved, (360.0, 180.0), vbounds, corner);
        assert_eq!(*saved.lock(), Some((360.0, 180.0)));
    }
}
