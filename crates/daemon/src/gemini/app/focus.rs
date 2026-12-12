use super::*;

pub const BUNDLE_ID: &str = "com.google.GeminiMacOS";

pub(super) static LAST_PID: AtomicI32 = AtomicI32::new(0);
/// Packed `(pid: u32 << 32) | (wid: u32)` of the user's last non-Gemini foreground target,
/// ensuring PID and `CGWindowID` are always updated and read atomically as a single pair.
pub(super) static LAST_NON_GEMINI_FRONT_TARGET: AtomicU64 = AtomicU64::new(0);
pub(super) static BACKGROUND_GUARD_ACTIVE: AtomicBool = AtomicBool::new(false);
pub(super) static OWN_PANEL_VISIBLE: AtomicBool = AtomicBool::new(false);
pub(super) static OWN_PANEL_WINDOW_ID: AtomicU32 = AtomicU32::new(0);
pub(super) static MENU_INTERACTION_DEPTH: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FocusTarget {
    pub pid: i32,
    pub wid: Option<u32>,
}

pub(super) fn pack_focus_target(pid: i32, wid: Option<u32>) -> u64 {
    if pid <= 0 {
        return 0;
    }
    ((pid as u32 as u64) << 32) | (wid.unwrap_or(0) as u64)
}

pub(super) fn unpack_focus_target(packed: u64) -> Option<FocusTarget> {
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

pub(super) fn store_front_target(pid: i32, wid: Option<u32>) {
    if pid <= 0 {
        return;
    }
    LAST_NON_GEMINI_FRONT_TARGET.store(pack_focus_target(pid, wid), Ordering::Release);
}

pub(super) fn load_front_target() -> Option<FocusTarget> {
    unpack_focus_target(LAST_NON_GEMINI_FRONT_TARGET.load(Ordering::Acquire))
}

pub(super) fn is_eligible_front_pid(
    candidate_pid: i32,
    gemini_pid: Option<i32>,
    own_pid: i32,
    own_panel_visible: bool,
) -> bool {
    candidate_pid > 0
        && Some(candidate_pid) != gemini_pid
        && (candidate_pid != own_pid || own_panel_visible)
}

fn resolve_window_id_for_pid(pid: i32) -> Option<u32> {
    if pid == std::process::id() as i32 {
        return own_panel_window_id();
    }
    crate::gemini::ax::focused_window_id(pid)
}

thread_local! {
    static WORKSPACE_FOCUS_OBSERVER: RefCell<Option<Retained<WorkspaceFocusObserver>>> =
        const { RefCell::new(None) };
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DeepGeminiWorkspaceFocusObserver"]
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
                let preserved_wid = if activated_pid == std::process::id() as i32 {
                    own_panel_window_id()
                } else {
                    load_front_target()
                        .filter(|t| t.pid == activated_pid)
                        .and_then(|t| t.wid)
                };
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
pub(super) fn on_window_server_notify(event: u32) {
    if event != crate::gemini::skylight::K_CGS_EVENT_FRONTMOST_APP_CHANGED
        && event != crate::gemini::skylight::K_CGS_EVENT_SPACE_CHANGED
    {
        return;
    }
    // No AX calls, proc scans, mutexes or AppKit on the WindowServer thread.
    // Window IDs are refreshed on ordinary driver operations. Never reactivate
    // a stale snapshot once the user has already switched to another app.
    let Some(front_pid) = crate::gemini::skylight::frontmost_pid() else {
        return;
    };
    let gemini = LAST_PID.load(Ordering::Acquire);
    if gemini <= 0 {
        return;
    }
    let own = std::process::id() as i32;
    if front_pid == gemini {
        if is_background_guard_active() && !is_menu_interaction_in_flight() {
            if let Some(target) = load_front_target()
                .filter(|t| is_eligible_front_pid(t.pid, Some(gemini), own, is_own_panel_visible()))
            {
                crate::gemini::skylight::activate_window_or_process(target.pid, target.wid);
            }
        }
    } else if is_eligible_front_pid(front_pid, Some(gemini), own, is_own_panel_visible()) {
        let wid = if front_pid == own {
            own_panel_window_id()
        } else {
            load_front_target()
                .filter(|t| t.pid == front_pid)
                .and_then(|t| t.wid)
        };
        store_front_target(front_pid, wid);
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
    let _ = crate::gemini::skylight::register_window_server_observer(on_window_server_notify);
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
    let was_active = BACKGROUND_GUARD_ACTIVE.swap(active, Ordering::AcqRel);
    if active && !was_active {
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

pub fn set_own_panel_window_id(wid: u32) {
    OWN_PANEL_WINDOW_ID.store(wid, Ordering::Release);
}

pub fn own_panel_window_id() -> Option<u32> {
    let wid = OWN_PANEL_WINDOW_ID.load(Ordering::Acquire);
    (wid != 0).then_some(wid)
}

pub fn record_own_panel_focused() {
    OWN_PANEL_VISIBLE.store(true, Ordering::Release);
    store_front_target(std::process::id() as i32, own_panel_window_id());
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

pub(super) fn resolve_restore_target_pid(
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
    let sls_front = crate::gemini::skylight::frontmost_pid();
    // If WindowServer already confirms Gemini is frontmost, skip the AX round-trip and return
    // the last recorded eligible non-Gemini target immediately.
    if sls_front.is_some() && sls_front == gemini_pid {
        return load_front_target().filter(|t| {
            alive(t.pid) && is_eligible_front_pid(t.pid, gemini_pid, own_pid, panel_visible)
        });
    }
    if panel_visible && sls_front == Some(own_pid) {
        let target = FocusTarget {
            pid: own_pid,
            wid: own_panel_window_id(),
        };
        store_front_target(target.pid, target.wid);
        return Some(target);
    }
    // Query WindowServer/HIServices directly first so Accessory apps (Spotlight, Raycast) and
    // sub-millisecond app switches not yet pumped by main-thread NSWorkspace are captured accurately,
    // along with the exact focused `CGWindowID` for SkyLight single-window restoration.
    let live = crate::gemini::ax::system_focused_target()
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
    if let Some(fp) = crate::gemini::skylight::frontmost_pid() {
        return fp == gpid;
    }
    // 2. Fallback to live Mach IPC queries against HIServices / Gemini's AXApplication.
    if crate::gemini::ax::system_focused_pid() == Some(gpid) {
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

pub(super) fn activate_focus_target(target: FocusTarget) -> bool {
    // Re-activating our own Accessory (`UIElement`) control panel above a Regular app requires
    // AppKit `ActivateIgnoringOtherApps`; SkyLight alone can leave it behind the underlying app.
    if target.pid == std::process::id() as i32 {
        #[allow(deprecated)]
        let opts = NSApplicationActivationOptions::ActivateIgnoringOtherApps;
        let activated = NSRunningApplication::currentApplication().activateWithOptions(opts);
        let sls = crate::gemini::skylight::activate_window_or_process(target.pid, target.wid);
        return activated || sls;
    }
    // 1. Prefer SkyLight `_SLPSSetFrontProcessWithOptions` + `SLPSPostEventRecordTo`:
    //    bypasses macOS 14+ Cooperative Activation throttling from background daemons and
    //    restores the exact `CGWindowID` as key window without raising unrelated windows.
    if crate::gemini::skylight::activate_window_or_process(target.pid, target.wid) {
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

pub(super) fn select_restore_window_id(
    target_pid: i32,
    preferred: Option<FocusTarget>,
    cached: Option<FocusTarget>,
    resolve_fallback: impl FnOnce(i32) -> Option<u32>,
) -> Option<u32> {
    preferred
        .filter(|t| t.pid == target_pid)
        .and_then(|t| t.wid)
        .or_else(|| cached.filter(|t| t.pid == target_pid).and_then(|t| t.wid))
        .or_else(|| resolve_fallback(target_pid))
}

pub(super) fn force_restore_focus_target(preferred: Option<FocusTarget>) -> bool {
    if is_menu_interaction_in_flight() {
        return false;
    }
    let gemini_pid = pid();
    if crate::gemini::skylight::frontmost_pid().is_some_and(|front| Some(front) != gemini_pid) {
        return false;
    }
    let cached = load_front_target();
    let preferred = match (preferred, cached) {
        (Some(old), Some(current)) if old.pid != current.pid => Some(current),
        _ => preferred,
    };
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
    let target_wid = select_restore_window_id(tp, preferred, cached, |p| {
        let w = resolve_window_id_for_pid(p);
        if w.is_some() {
            store_front_target(p, w);
        }
        w
    });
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

pub(super) fn restore_focus_target_if_gemini_active(preferred: Option<FocusTarget>) -> bool {
    if is_menu_interaction_in_flight() {
        return false;
    }
    if !is_gemini_frontmost() {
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
pub(super) fn enforce_background_isolation_target(preferred: Option<FocusTarget>) -> bool {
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

    pub(super) fn capture_focus_only(enabled: bool) -> Self {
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

    /// If our own Accessory control panel was the focused target before an operation (such as
    /// `open -g -j` launching Gemini hidden) and macOS promoted the underlying Regular app in its
    /// place, re-activate our control panel so it does not disappear behind other windows.
    pub(super) fn restore_own_panel_if_displaced(&self) {
        if !self.enabled || !is_own_panel_visible() {
            return;
        }
        let own_pid = std::process::id() as i32;
        let Some(prev) = self.prev_target.filter(|t| t.pid == own_pid) else {
            return;
        };
        if crate::gemini::skylight::frontmost_pid() != Some(own_pid) {
            let target = FocusTarget {
                pid: own_pid,
                wid: prev.wid.or_else(own_panel_window_id),
            };
            let _ = activate_focus_target(target);
            store_front_target(target.pid, target.wid);
        }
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
